import { normalizeWorkspacePathIdentity } from '../../shared/workspacePath';
import { LEGACY_STORAGE_KEY_RENAMES } from './legacyStorageMigration';

export const GLOBAL_SIDEBAR_PREFERENCE_KEY = 'agenteam.globalSidebar.v1';
export const SIDEBAR_WORKSPACE_MODE_KEY = 'agenteam:sidebar-workspace-mode:v1';
export type SidebarWorkspaceMode = 'chat' | 'meeting';

/**
 * Derive the sidebar workspace mode from the currently active tab view so the
 * top mode-switch button and lower sidebar list stay aligned with the canvas
 * on app startup and tab switches.
 */
export function resolveSidebarWorkspaceModeForView(
  view: string | null | undefined,
): SidebarWorkspaceMode {
  return view === 'meeting' ? 'meeting' : 'chat';
}

export function loadSidebarWorkspaceMode(
  storage?: Pick<Storage, 'getItem'>,
): SidebarWorkspaceMode {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    return target?.getItem(SIDEBAR_WORKSPACE_MODE_KEY) === 'meeting' ? 'meeting' : 'chat';
  } catch {
    return 'chat';
  }
}

export type ChatModeReturnAction =
  | { kind: 'noop' }
  | { kind: 'focus'; tabId: string }
  | { kind: 'open-launcher' };

/**
 * Determine where the main canvas should navigate when leaving `meeting` sidebar
 * mode back to `chat` mode so the user is never trapped on a meeting tab.
 */
export function resolveChatModeReturnTarget(
  tabs: ReadonlyArray<{ id: string; view: string }>,
  activeTabId: string | null | undefined,
): ChatModeReturnAction {
  const current = tabs.find((tab) => tab.id === activeTabId);
  if (current?.view !== 'meeting') return { kind: 'noop' };
  const target =
    tabs.find((tab) => tab.view === 'chat')
    ?? tabs.find((tab) => tab.view === 'launcher')
    ?? tabs.find((tab) => tab.view !== 'meeting');
  return target ? { kind: 'focus', tabId: target.id } : { kind: 'open-launcher' };
}

export function saveSidebarWorkspaceMode(
  mode: SidebarWorkspaceMode,
  storage?: Pick<Storage, 'setItem'>,
): boolean {
  try {
    const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (!target) return false;
    target.setItem(SIDEBAR_WORKSPACE_MODE_KEY, mode);
    return true;
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to save sidebar workspace mode:', error);
    return false;
  }
}
export const LEGACY_AUTOMATION_HISTORY_KEY = 'myagents.launcher.showAutomationHistorySessions';
export const LEGACY_CHAT_AUTOMATION_HISTORY_KEY = 'agenteam.chat.showAutomationHistorySessions';
export const LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY = LEGACY_STORAGE_KEY_RENAMES.find(
  ([, current]) => current === LEGACY_CHAT_AUTOMATION_HISTORY_KEY,
)?.[0] ?? '';
export const GLOBAL_SIDEBAR_RAIL_WIDTH = 64;
export const GLOBAL_SIDEBAR_DEFAULT_WIDTH = 256;
export const GLOBAL_SIDEBAR_MIN_WIDTH = 224;
export const GLOBAL_SIDEBAR_MAX_WIDTH = 480;
export const GLOBAL_SIDEBAR_COLLAPSE_THRESHOLD = GLOBAL_SIDEBAR_MIN_WIDTH / 2;
export const GLOBAL_SIDEBAR_DRAG_TRANSITION_MS = 200;
export const GLOBAL_SIDEBAR_BUTTON_TRANSITION_MS = 200;

const LEGACY_AUTOMATION_KEYS = [
  LEGACY_AUTOMATION_HISTORY_KEY,
  LEGACY_CHAT_AUTOMATION_HISTORY_KEY,
  ...(LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY ? [LEGACY_PRE_RENAME_CHAT_AUTOMATION_KEY] : []),
] as const;

export function normalizeGlobalSidebarWidth(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(GLOBAL_SIDEBAR_MAX_WIDTH, Math.max(GLOBAL_SIDEBAR_MIN_WIDTH, Math.round(value)))
    : GLOBAL_SIDEBAR_DEFAULT_WIDTH;
}

export type GlobalSidebarPreferredMode = 'expanded' | 'rail';

export interface GlobalSidebarPreferenceV1 {
  version: 1;
  preferredMode: GlobalSidebarPreferredMode;
  expandedWidth: number;
  /** Projects the user folded away; every other project shows its tasks. */
  collapsedWorkspaceKeys: string[];
  /** Teams explicitly expanded in meeting-mode sidebar cards (default empty = all collapsed). */
  expandedTeamCardKeys?: string[];
  showAutomationSessions: boolean;
  sessionView: 'all' | 'favorites';
}

export const DEFAULT_GLOBAL_SIDEBAR_PREFERENCE: GlobalSidebarPreferenceV1 = {
  version: 1,
  preferredMode: 'expanded',
  expandedWidth: GLOBAL_SIDEBAR_DEFAULT_WIDTH,
  collapsedWorkspaceKeys: [],
  expandedTeamCardKeys: [],
  showAutomationSessions: false,
  sessionView: 'all',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeWorkspaceKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const candidate of value) {
    if (typeof candidate !== 'string' || candidate.trim() === '') continue;
    keys.add(normalizeWorkspacePathIdentity(candidate));
  }
  return [...keys];
}

export function parseGlobalSidebarPreference(value: unknown): GlobalSidebarPreferenceV1 | null {
  if (!isRecord(value) || value.version !== 1) return null;
  if (value.preferredMode !== 'expanded' && value.preferredMode !== 'rail') return null;

  const expandedTeamCardKeys = Array.isArray(value.expandedTeamCardKeys)
    ? normalizeWorkspaceKeys(value.expandedTeamCardKeys)
    : undefined;

  return {
    version: 1,
    preferredMode: value.preferredMode,
    expandedWidth: normalizeGlobalSidebarWidth(value.expandedWidth),
    collapsedWorkspaceKeys: normalizeWorkspaceKeys(value.collapsedWorkspaceKeys),
    ...(expandedTeamCardKeys !== undefined ? { expandedTeamCardKeys } : {}),
    showAutomationSessions: typeof value.showAutomationSessions === 'boolean'
      ? value.showAutomationSessions
      : false,
    sessionView: value.sessionView === 'favorites' ? 'favorites' : 'all',
  };
}

const showAutomationCache = new WeakMap<object, boolean>();

function resolveDefaultStorage(): Storage | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

export function loadGlobalSidebarPreference(storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): GlobalSidebarPreferenceV1 {
  try {
    const target = storage ?? window.localStorage;
    const loaded = readGlobalSidebarPreference(target);
    showAutomationCache.set(target, loaded.showAutomationSessions);
    return loaded;
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to read sidebar preference:', error);
    return { ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE };
  }
}

function removeLegacyAutomationKeys(storage: Pick<Storage, 'getItem' | 'removeItem'>): void {
  for (const key of LEGACY_AUTOMATION_KEYS) {
    try {
      if (storage.getItem(key) !== null) {
        storage.removeItem(key);
      }
    } catch (error) {
      console.warn('[GlobalSidebar] Failed to remove legacy automation preference:', error);
    }
  }
}

function readGlobalSidebarPreference(storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>): GlobalSidebarPreferenceV1 {
  const raw = storage.getItem(GLOBAL_SIDEBAR_PREFERENCE_KEY);
  if (raw) {
    try {
      const parsed = parseGlobalSidebarPreference(JSON.parse(raw));
      if (parsed) {
        // Sidebar preference is authoritative when present; clean up any
        // lingering legacy chat/launcher keys so legacyStorageMigration cannot
        // resurrect them later.
        removeLegacyAutomationKeys(storage);
        return parsed;
      }
      console.warn('[GlobalSidebar] Ignoring unsupported sidebar preference');
    } catch (error) {
      console.warn('[GlobalSidebar] Ignoring malformed sidebar preference:', error);
    }
  }

  const migratedShowAutomation = LEGACY_AUTOMATION_KEYS.some((key) => storage.getItem(key) === 'true');
  const migrated: GlobalSidebarPreferenceV1 = {
    ...DEFAULT_GLOBAL_SIDEBAR_PREFERENCE,
    showAutomationSessions: migratedShowAutomation,
  };
  try {
    storage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify(migrated));
    removeLegacyAutomationKeys(storage);
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to persist migrated sidebar preference:', error);
  }
  return migrated;
}

const showAutomationListeners = new Set<() => void>();
let storageListenerAttached = false;

function notifyShowAutomationListeners(): void {
  for (const listener of showAutomationListeners) {
    listener();
  }
}

function handleWindowStorageEvent(event: StorageEvent): void {
  if (
    event.key === null
    || event.key === GLOBAL_SIDEBAR_PREFERENCE_KEY
    || (LEGACY_AUTOMATION_KEYS as readonly string[]).includes(event.key)
  ) {
    const target = resolveDefaultStorage();
    if (target) {
      showAutomationCache.delete(target);
      loadGlobalSidebarPreference(target);
    }
    notifyShowAutomationListeners();
  }
}

export function __resetShowAutomationSessionsForTest(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): void {
  const target = storage ?? resolveDefaultStorage();
  if (target) {
    showAutomationCache.delete(target);
  }
}

export function saveGlobalSidebarPreference(
  storage: Pick<Storage, 'setItem'>,
  preference: GlobalSidebarPreferenceV1,
): boolean {
  showAutomationCache.set(storage, preference.showAutomationSessions);
  try {
    storage.setItem(GLOBAL_SIDEBAR_PREFERENCE_KEY, JSON.stringify(preference));
    notifyShowAutomationListeners();
    return true;
  } catch (error) {
    console.warn('[GlobalSidebar] Failed to persist sidebar preference:', error);
    return false;
  }
}

/**
 * Single source of truth for the global "show automation sessions" preference,
 * backed by `agenteam.globalSidebar.v1.showAutomationSessions`.
 *
 * Cached in memory so `useSyncExternalStore` snapshot reads are pure, O(1),
 * and touch storage at most once (on first read or cross-window `storage` event).
 */
export function getShowAutomationSessions(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): boolean {
  const target = storage ?? resolveDefaultStorage();
  if (!target) return false;
  const cached = showAutomationCache.get(target);
  if (cached !== undefined) return cached;
  const loaded = loadGlobalSidebarPreference(target).showAutomationSessions;
  showAutomationCache.set(target, loaded);
  return loaded;
}

export function setShowAutomationSessions(
  next: boolean,
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): boolean {
  const target = storage ?? resolveDefaultStorage();
  if (!target) return false;
  const current = loadGlobalSidebarPreference(target);
  showAutomationCache.set(target, next);
  if (current.showAutomationSessions === next) {
    notifyShowAutomationListeners();
    return true;
  }
  return saveGlobalSidebarPreference(target, {
    ...current,
    showAutomationSessions: next,
  });
}

export function toggleShowAutomationSessions(
  storage?: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>,
): boolean {
  const current = getShowAutomationSessions(storage);
  return setShowAutomationSessions(!current, storage);
}

export function subscribeShowAutomationSessions(listener: () => void): () => void {
  showAutomationListeners.add(listener);
  if (!storageListenerAttached && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', handleWindowStorageEvent);
    storageListenerAttached = true;
  }
  return () => {
    showAutomationListeners.delete(listener);
    if (showAutomationListeners.size === 0 && storageListenerAttached && typeof window !== 'undefined') {
      window.removeEventListener('storage', handleWindowStorageEvent);
      storageListenerAttached = false;
    }
  };
}

/** Expanded = every valid project the user has not folded away. */
export function resolveExpandedWorkspaceKeys(
  preference: GlobalSidebarPreferenceV1,
  validWorkspacePaths: readonly string[],
): string[] {
  const collapsed = new Set(preference.collapsedWorkspaceKeys);
  return validWorkspacePaths
    .map(normalizeWorkspacePathIdentity)
    .filter((key) => !collapsed.has(key));
}

/** Expanded team cards in meeting mode (default empty = all collapsed). */
export function resolveExpandedTeamCardKeys(
  preference: GlobalSidebarPreferenceV1,
  validWorkspacePaths: readonly string[],
): string[] {
  const expanded = new Set(preference.expandedTeamCardKeys ?? []);
  if (expanded.size === 0) return [];
  return validWorkspacePaths
    .map(normalizeWorkspacePathIdentity)
    .filter((key) => expanded.has(key));
}

export function pruneRemovedWorkspaceKeys(
  preference: GlobalSidebarPreferenceV1,
  validWorkspacePaths: readonly string[],
): GlobalSidebarPreferenceV1 {
  const validKeys = new Set(validWorkspacePaths.map(normalizeWorkspacePathIdentity));
  const collapsedWorkspaceKeys = preference.collapsedWorkspaceKeys.filter((key) => validKeys.has(key));
  const currentExpandedCards = preference.expandedTeamCardKeys;
  const expandedTeamCardKeys = currentExpandedCards?.filter((key) => validKeys.has(key));
  const collapsedUnchanged = collapsedWorkspaceKeys.length === preference.collapsedWorkspaceKeys.length;
  const expandedCardsUnchanged = currentExpandedCards === undefined
    || expandedTeamCardKeys?.length === currentExpandedCards.length;
  if (collapsedUnchanged && expandedCardsUnchanged) return preference;
  return {
    ...preference,
    collapsedWorkspaceKeys,
    ...(expandedTeamCardKeys !== undefined ? { expandedTeamCardKeys } : {}),
  };
}

export function resolveGlobalSidebarMode(
  preferredMode: GlobalSidebarPreferredMode,
  forceRail: boolean,
): GlobalSidebarPreferredMode {
  return forceRail ? 'rail' : preferredMode;
}
