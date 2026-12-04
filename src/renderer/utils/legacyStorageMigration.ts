/**
 * One-time move of renderer preferences stored under the pre-rename
 * `myagents` localStorage keys onto their `agenteam` names.
 *
 * Every window shares one origin and therefore one localStorage, and
 * `main.tsx` runs this through `legacyStorageMigration.boot` before any other
 * module can read a preference. For each pair the current key wins: an old
 * value is copied only when the new key is absent, then the old key is
 * removed so the move happens once. The two theme bootstrap scripts run
 * before this module and read the old theme key themselves as a fallback.
 */

export const LEGACY_STORAGE_KEY_RENAMES: ReadonlyArray<readonly [legacy: string, current: string]> = [
  ['myagents.openTabs.v1', 'agenteam.openTabs.v1'],
  ['myagents.globalSidebar.v1', 'agenteam.globalSidebar.v1'],
  ['myagents.chat.showAutomationHistorySessions', 'agenteam.chat.showAutomationHistorySessions'],
  ['myagents:theme-bootstrap', 'agenteam:theme-bootstrap'],
  ['myagents:task-center:view', 'agenteam:task-center:view'],
  ['myagents:lastProjectDir', 'agenteam:lastProjectDir'],
  ['myagents:chat-scroll-debug', 'agenteam:chat-scroll-debug'],
  ['myagents:perf', 'agenteam:perf'],
  // Identity values: moving them keeps the Hub device and analytics hashes stable.
  ['myagents_device_id', 'agenteam_device_id'],
  ['myagents_analytics_pepper', 'agenteam_analytics_pepper'],
  // Browser development mode only.
  ['myagents:config', 'agenteam:config'],
  ['myagents:projects', 'agenteam:projects'],
  ['myagents:providers', 'agenteam:providers'],
];

/** Per-run marker of the native theme script; nothing to carry over. */
const RETIRED_STORAGE_KEYS = ['myagents:theme-native-bootstrap-run'];

export function migrateLegacyStorageKeys(storage: Storage | undefined = globalThis.localStorage): void {
  if (!storage) return;
  for (const [legacy, current] of LEGACY_STORAGE_KEY_RENAMES) {
    try {
      const value = storage.getItem(legacy);
      if (value === null) continue;
      if (storage.getItem(current) === null) storage.setItem(current, value);
      storage.removeItem(legacy);
    } catch {
      // Private mode or a full quota must not block startup; the old value
      // simply stays where it is and the preference falls back to default.
    }
  }
  for (const key of RETIRED_STORAGE_KEYS) {
    try {
      storage.removeItem(key);
    } catch {
      // See above.
    }
  }
}
