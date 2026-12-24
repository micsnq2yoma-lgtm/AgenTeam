import { describe, expect, it, vi } from 'vitest';
import scriptTemplate from './native-bootstrap-script.js?raw';

const BOOTSTRAP_KEY = 'agenteam:theme-bootstrap';
const APPEARANCE_MARKER = '__AGENTEAM_APPEARANCE_MODE__';
const RUN_ID_MARKER = '__AGENTEAM_BOOTSTRAP_RUN_ID__';
const WINDOW_LABEL_MARKER = '__AGENTEAM_WINDOW_LABEL__';

class MemoryStorage implements Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

function executeScript(
  storage: MemoryStorage,
  appearanceMode: 'light' | 'dark' | 'system',
  runId = 'native-run-1',
): void {
  const script = scriptTemplate
    .replace(APPEARANCE_MARKER, JSON.stringify(appearanceMode))
    .replace(RUN_ID_MARKER, JSON.stringify(runId))
    .replace(WINDOW_LABEL_MARKER, JSON.stringify('main'));
  expect(script).not.toContain(APPEARANCE_MARKER);
  expect(script).not.toContain(RUN_ID_MARKER);
  expect(script).not.toContain(WINDOW_LABEL_MARKER);
  Function('localStorage', script)(storage);
}

function readSnapshot(storage: MemoryStorage): Record<string, unknown> {
  return JSON.parse(storage.getItem(BOOTSTRAP_KEY) ?? 'null') as Record<string, unknown>;
}

describe('native Theme bootstrap script', () => {
  it('uses the current product default and durable appearance when no snapshot exists', () => {
    const storage = new MemoryStorage();

    executeScript(storage, 'dark');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'agenteam-warm',
      appearanceMode: 'dark',
      themeSelectionExplicit: false,
    });
  });

  it('preserves the renderer-resolved Theme ID while aligning appearance', () => {
    const storage = new MemoryStorage();
    storage.setItem(BOOTSTRAP_KEY, JSON.stringify({
      version: 1,
      themeId: 'registered-partner-theme',
      appearanceMode: 'light',
    }));

    executeScript(storage, 'system');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'registered-partner-theme',
      appearanceMode: 'system',
      themeSelectionExplicit: true,
    });
  });

  it('maps a Theme ID saved under the upstream product name to its current ID', () => {
    const storage = new MemoryStorage();
    storage.setItem(BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: 'myagents-default',
      appearanceMode: 'light',
      themeSelectionExplicit: true,
    }));

    executeScript(storage, 'light');

    expect(readSnapshot(storage)).toMatchObject({ themeId: 'agenteam-warm', themeSelectionExplicit: true });
  });

  it.each([
    'agenteam-default', 'default', 'default-black', 'sage',
    'absolutely',
    'linear',
    'proof',
    'codex',
    'raycast',
  ] as const)('falls back retired Theme ID %s to agenteam-warm without error', (retiredId) => {
    const storage = new MemoryStorage();
    storage.setItem(BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: retiredId,
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));

    executeScript(storage, 'dark');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'agenteam-warm',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    });
  });

  it('reads a snapshot stored under the pre-rename key and rewrites it under the current key', () => {
    const storage = new MemoryStorage();
    storage.setItem('myagents:theme-bootstrap', JSON.stringify({
      version: 2,
      themeId: 'agenteam-default',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));

    executeScript(storage, 'dark');

    expect(readSnapshot(storage)).toMatchObject({ themeId: 'agenteam-warm', themeSelectionExplicit: true });
  });

  it('repairs a corrupt snapshot instead of skipping appearance alignment', () => {
    const storage = new MemoryStorage();
    storage.setItem(BOOTSTRAP_KEY, '{corrupt');
    storage.setItem('theme', 'light');

    executeScript(storage, 'dark');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'agenteam-warm',
      appearanceMode: 'dark',
      themeSelectionExplicit: false,
    });
    expect(storage.getItem('theme')).toBeNull();
  });

  it('does not let an implicit snapshot pin a previous product default', () => {
    const storage = new MemoryStorage();
    storage.setItem(BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: 'agenteam-default',
      appearanceMode: 'light',
      themeSelectionExplicit: false,
    }));

    executeScript(storage, 'system');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'agenteam-warm',
      appearanceMode: 'system',
      themeSelectionExplicit: false,
    });
  });

  it('does not let a reload restore stale process-start appearance', () => {
    const storage = new MemoryStorage();
    executeScript(storage, 'light', 'native-run-1');

    // ThemeRuntime publishes a newer selection before AppErrorBoundary reloads.
    storage.setItem(BOOTSTRAP_KEY, JSON.stringify({
      version: 2,
      themeId: 'registered-partner-theme',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    }));
    executeScript(storage, 'light', 'native-run-1');

    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'registered-partner-theme',
      appearanceMode: 'dark',
      themeSelectionExplicit: true,
    });

    // A new native process gets a new run ID and must align from disk again.
    executeScript(storage, 'system', 'native-run-2');
    expect(readSnapshot(storage)).toEqual({
      version: 2,
      themeId: 'registered-partner-theme',
      appearanceMode: 'system',
      themeSelectionExplicit: true,
    });
  });

  it('reports pre-module stages and captures early errors without owning startup', async () => {
    const runtime = globalThis as unknown as {
      __TAURI_INTERNALS__?: { invoke: ReturnType<typeof vi.fn> };
      __AGENTEAM_BOOT_OBSERVABILITY_INSTALLED__?: boolean;
      addEventListener?: (event: string, handler: (payload: Record<string, unknown>) => void) => void;
    };
    const previousInternals = runtime.__TAURI_INTERNALS__;
    const previousAddEventListener = runtime.addEventListener;
    const listeners = new Map<string, (payload: Record<string, unknown>) => void>();
    const invoke = vi.fn<(command: string, payload: Record<string, unknown>) => Promise<void>>(
      async () => undefined,
    );
    try {
      runtime.__TAURI_INTERNALS__ = { invoke };
      runtime.addEventListener = (
        event: string,
        handler: (payload: Record<string, unknown>) => void,
      ) => { listeners.set(event, handler); };
      delete runtime.__AGENTEAM_BOOT_OBSERVABILITY_INSTALLED__;

      executeScript(new MemoryStorage(), 'dark');
      listeners.get('error')?.({
        filename: 'app.js',
        lineno: 7,
        colno: 9,
        error: new Error('boom'),
      });
      await Promise.resolve();

      expect(invoke.mock.calls).toEqual(expect.arrayContaining([
        ['cmd_record_renderer_boot_event', {
          stage: 'native-init-script',
          windowLabel: 'main',
          detail: undefined,
        }],
        ['cmd_record_renderer_boot_event', {
          stage: 'theme-native-bootstrap-complete',
          windowLabel: 'main',
          detail: undefined,
        }],
      ]));
      expect(invoke.mock.calls.some(([, payload]) => (
        payload.stage === 'renderer-uncaught-error'
        && payload.windowLabel === 'main'
        && String(payload.detail).includes('boom')
      ))).toBe(true);
    } finally {
      runtime.__TAURI_INTERNALS__ = previousInternals;
      runtime.addEventListener = previousAddEventListener;
      delete runtime.__AGENTEAM_BOOT_OBSERVABILITY_INSTALLED__;
    }
  });
});
