import { describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
  GLOBAL_SIDEBAR_BUTTON_TRANSITION_MS,
  GLOBAL_SIDEBAR_COLLAPSE_THRESHOLD,
  GLOBAL_SIDEBAR_DRAG_TRANSITION_MS,
  GLOBAL_SIDEBAR_MIN_WIDTH,
  getShowAutomationSessions,
  GLOBAL_SIDEBAR_PREFERENCE_KEY,
  LEGACY_AUTOMATION_HISTORY_KEY,
  LEGACY_CHAT_AUTOMATION_HISTORY_KEY,
  LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY,
  loadGlobalSidebarPreference,
  normalizeGlobalSidebarWidth,
  parseGlobalSidebarPreference,
  pruneRemovedWorkspaceKeys,
  resolveExpandedWorkspaceKeys,
  resolveGlobalSidebarMode,
  saveGlobalSidebarPreference,
  setShowAutomationSessions,
  subscribeShowAutomationSessions,
  toggleShowAutomationSessions,
} from './globalSidebarPreference';
import { migrateLegacyStorageKeys } from './legacyStorageMigration';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: vi.fn((key: string) => { values.delete(key); }),
    values,
  };
}

describe('globalSidebarPreference', () => {
  it.each([undefined, null, '300', NaN, Infinity, -Infinity])('defaults invalid width %s', (value) => {
    expect(normalizeGlobalSidebarWidth(value)).toBe(256);
  });

  it.each([[200, 224], [360, 360], [420, 420], [600, 480], [301.6, 302], [256, 256]])('normalizes width %s to %s', (input, expected) => {
    expect(normalizeGlobalSidebarWidth(input)).toBe(expected);
  });

  it('upgrades old preferences without losing existing choices', () => {
    const old = { version: 1, preferredMode: 'rail',
      collapsedWorkspaceKeys: ['/work/a'], showAutomationSessions: true, sessionView: 'favorites' };
    expect(parseGlobalSidebarPreference(old)).toEqual({ ...old, expandedWidth: 256 });
    expect(parseGlobalSidebarPreference({ ...old, expandedWidth: 'broken' })).toEqual({ ...old, expandedWidth: 256 });
    const storage = memoryStorage();
    expect(saveGlobalSidebarPreference(storage, { ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE, expandedWidth: 312 })).toBe(true);
    expect(loadGlobalSidebarPreference(storage).expandedWidth).toBe(312);
  });

  it('keeps the sidebar usable when storage cannot be read or written', () => {
    const storage = memoryStorage();
    storage.getItem.mockImplementation(() => { throw new Error('blocked'); });
    expect(loadGlobalSidebarPreference(storage)).toEqual(DEFAULT_GLOBAL_SIDEBAR_PREFERENCE);
    storage.setItem.mockImplementation(() => { throw new Error('full'); });
    expect(saveGlobalSidebarPreference(storage, DEFAULT_GLOBAL_SIDEBAR_PREFERENCE)).toBe(false);
  });

  it('fails soft on malformed or unsupported persisted values', () => {
    expect(parseGlobalSidebarPreference({ version: 2 })).toBeNull();
    const storage = memoryStorage({ [GLOBAL_SIDEBAR_PREFERENCE_KEY]: '{broken' });
    expect(loadGlobalSidebarPreference(storage)).toEqual(DEFAULT_GLOBAL_SIDEBAR_PREFERENCE);
  });

  it('migrates the old automation history choice once', () => {
    const storage = memoryStorage({ [LEGACY_AUTOMATION_HISTORY_KEY]: 'true' });
    const preference = loadGlobalSidebarPreference(storage);
    expect(preference.showAutomationSessions).toBe(true);
    expect(storage.removeItem).toHaveBeenCalledWith(LEGACY_AUTOMATION_HISTORY_KEY);
    expect(JSON.parse(storage.values.get(GLOBAL_SIDEBAR_PREFERENCE_KEY) ?? '{}')).toMatchObject({
      version: 1,
      showAutomationSessions: true,
    });
  });

  it('keeps existing sidebar showAutomationSessions as authoritative and cleans legacy chat keys without resurrection', () => {
    const storage = memoryStorage({
      [GLOBAL_SIDEBAR_PREFERENCE_KEY]: JSON.stringify({
        ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
        showAutomationSessions: false,
      }),
      [LEGACY_CHAT_AUTOMATION_HISTORY_KEY]: 'true',
      [LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY]: 'true',
    });

    const preference = loadGlobalSidebarPreference(storage);
    expect(preference.showAutomationSessions).toBe(false);
    expect(storage.values.has(LEGACY_CHAT_AUTOMATION_HISTORY_KEY)).toBe(false);
    expect(storage.values.has(LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY)).toBe(false);

    // Running legacyStorageMigration afterwards must NOT resurrect the deleted chat key.
    migrateLegacyStorageKeys(storage as unknown as Storage);
    expect(storage.values.has(LEGACY_CHAT_AUTOMATION_HISTORY_KEY)).toBe(false);
    expect(loadGlobalSidebarPreference(storage).showAutomationSessions).toBe(false);
  });

  it('migrates legacy chat automation key when sidebar preference does not exist yet', () => {
    const storage = memoryStorage({ [LEGACY_CHAT_AUTOMATION_HISTORY_KEY]: 'true' });
    const preference = loadGlobalSidebarPreference(storage);
    expect(preference.showAutomationSessions).toBe(true);
    expect(storage.values.has(LEGACY_CHAT_AUTOMATION_HISTORY_KEY)).toBe(false);
  });

  it('caches showAutomationSessions after first read so repeated snapshot calls do not touch storage', () => {
    const storage = memoryStorage({
      [GLOBAL_SIDEBAR_PREFERENCE_KEY]: JSON.stringify({
        ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
        showAutomationSessions: true,
      }),
    });

    expect(getShowAutomationSessions(storage)).toBe(true);
    const readsAfterInit = storage.getItem.mock.calls.length;
    expect(readsAfterInit).toBeGreaterThan(0);

    // Repeated snapshot reads must be pure and never touch storage again.
    expect(getShowAutomationSessions(storage)).toBe(true);
    expect(getShowAutomationSessions(storage)).toBe(true);
    expect(getShowAutomationSessions(storage)).toBe(true);
    expect(storage.getItem.mock.calls.length).toBe(readsAfterInit);
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('notifies subscribers when showAutomationSessions is updated or toggled', () => {
    const storage = memoryStorage();
    const listener = vi.fn();
    const unsubscribe = subscribeShowAutomationSessions(listener);
    try {
      expect(getShowAutomationSessions(storage)).toBe(false);
      setShowAutomationSessions(true, storage);
      expect(getShowAutomationSessions(storage)).toBe(true);
      expect(listener).toHaveBeenCalledTimes(1);
      toggleShowAutomationSessions(storage);
      expect(getShowAutomationSessions(storage)).toBe(false);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
    }
  });

  it('shows every project expanded until the user folds it away', () => {
    expect(resolveExpandedWorkspaceKeys(DEFAULT_GLOBAL_SIDEBAR_PREFERENCE, ['/work/a', '/work/b/']))
      .toEqual(['/work/a', '/work/b']);
    const folded = { ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE, collapsedWorkspaceKeys: ['/work/a'] };
    expect(resolveExpandedWorkspaceKeys(folded, ['/work/a', '/work/b'])).toEqual(['/work/b']);
  });

  it('prunes removed workspaces and keeps automatic rail separate from preference', () => {
    const preference = {
      ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
      preferredMode: 'expanded' as const,
      collapsedWorkspaceKeys: ['/work/a', '/work/b'],
    };
    expect(pruneRemovedWorkspaceKeys(preference, ['/work/b']).collapsedWorkspaceKeys).toEqual(['/work/b']);
    expect(resolveGlobalSidebarMode(preference.preferredMode, true)).toBe('rail');
    expect(resolveGlobalSidebarMode(preference.preferredMode, false)).toBe('expanded');
  });

  it('defines half-minWidth collapse threshold and dual-speed motion timings', () => {
    expect(GLOBAL_SIDEBAR_COLLAPSE_THRESHOLD).toBe(GLOBAL_SIDEBAR_MIN_WIDTH / 2);
    expect(GLOBAL_SIDEBAR_DRAG_TRANSITION_MS).toBe(220);
    expect(GLOBAL_SIDEBAR_BUTTON_TRANSITION_MS).toBe(260);
  });
});
