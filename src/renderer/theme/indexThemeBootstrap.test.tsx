import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const html = readFileSync(resolve(import.meta.dirname, '../index.html'), 'utf8');
const inlineScript = html.match(/<script>([\s\S]*?)<\/script>/)?.[1] ?? '';

function runBootstrap(): void {
  Function(inlineScript)();
}

describe('pre-React Theme bootstrap', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
    delete document.documentElement.dataset.themeId;
    delete document.documentElement.dataset.colorScheme;
    document.documentElement.style.colorScheme = '';
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true })));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('establishes default system-dark root state even when the snapshot JSON is malformed', () => {
    localStorage.setItem('agenteam:theme-bootstrap', '{');
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
    expect(document.documentElement).toHaveClass('dark');
    expect(document.documentElement.style.colorScheme).toBe('dark');
  });

  it('establishes the same safe root state when storage access throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
  });

  it('preserves a future Theme ID for runtime resolution while still setting a complete scheme', () => {
    localStorage.setItem('agenteam:theme-bootstrap', JSON.stringify({
      version: 1,
      themeId: 'future-partner-theme',
      appearanceMode: 'light',
    }));
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('future-partner-theme');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
    expect(document.documentElement).not.toHaveClass('dark');
  });

  it('maps a Theme ID saved under the upstream product name before the first paint', () => {
    localStorage.setItem('agenteam:theme-bootstrap', JSON.stringify({
      version: 2,
      themeId: 'myagents-light',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-light');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
  });

  it('reads a snapshot stored under the pre-rename key before the first paint', () => {
    localStorage.setItem('myagents:theme-bootstrap', JSON.stringify({
      version: 2,
      themeId: 'agenteam-light',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-light');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
  });

  it.each([
    'agenteam-default', 'default', 'default-black', 'sage',
    'absolutely',
    'linear',
    'proof',
    'codex',
    'raycast',
  ] as const)('falls back retired Theme ID %s to agenteam-warm before the first paint', (retiredId) => {
    localStorage.setItem('agenteam:theme-bootstrap', JSON.stringify({
      version: 2,
      themeId: retiredId,
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
    expect(document.documentElement.dataset.colorScheme).toBe('dark');
  });

  it('uses the current product default when the snapshot is not an explicit choice', () => {
    localStorage.setItem('agenteam:theme-bootstrap', JSON.stringify({
      version: 2,
      themeId: 'agenteam-default',
      appearanceMode: 'light',
      themeSelectionExplicit: false,
    }));
    runBootstrap();

    expect(document.documentElement.dataset.themeId).toBe('agenteam-warm');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
  });
});
