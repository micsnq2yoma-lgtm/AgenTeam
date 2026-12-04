import { beforeEach, describe, expect, it } from 'vitest';

import { LEGACY_STORAGE_KEY_RENAMES, migrateLegacyStorageKeys } from './legacyStorageMigration';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number { return this.values.size; }
  clear(): void { this.values.clear(); }
  getItem(key: string): string | null { return this.values.get(key) ?? null; }
  key(index: number): string | null { return [...this.values.keys()][index] ?? null; }
  removeItem(key: string): void { this.values.delete(key); }
  setItem(key: string, value: string): void { this.values.set(key, value); }
}

let localStorage: MemoryStorage;

describe('legacy localStorage key migration', () => {
  beforeEach(() => {
    localStorage = new MemoryStorage();
  });

  it('moves every pre-rename preference onto its agenteam key once', () => {
    for (const [legacy] of LEGACY_STORAGE_KEY_RENAMES) localStorage.setItem(legacy, `value of ${legacy}`);

    migrateLegacyStorageKeys(localStorage);

    for (const [legacy, current] of LEGACY_STORAGE_KEY_RENAMES) {
      expect(localStorage.getItem(current)).toBe(`value of ${legacy}`);
      expect(localStorage.getItem(legacy)).toBeNull();
    }
  });

  it('keeps a value already written under the current key', () => {
    localStorage.setItem('myagents.openTabs.v1', 'old');
    localStorage.setItem('agenteam.openTabs.v1', 'new');

    migrateLegacyStorageKeys(localStorage);

    expect(localStorage.getItem('agenteam.openTabs.v1')).toBe('new');
    expect(localStorage.getItem('myagents.openTabs.v1')).toBeNull();
  });

  it('drops the retired native theme run marker and tolerates missing storage', () => {
    localStorage.setItem('myagents:theme-native-bootstrap-run', 'run-1');
    migrateLegacyStorageKeys(localStorage);
    expect(localStorage.getItem('myagents:theme-native-bootstrap-run')).toBeNull();
    expect(() => migrateLegacyStorageKeys(undefined)).not.toThrow();
  });

  it('renames every current key to the agenteam prefix', () => {
    for (const [legacy, current] of LEGACY_STORAGE_KEY_RENAMES) {
      expect(current).toBe(legacy.replace(/^myagents/, 'agenteam'));
    }
  });
});
