/**
 * Tab.sessionId cleanup helpers for the `session:sidecar-terminal` Tauri
 * event flow. The Rust SidecarManager broadcasts `terminal_events` only when
 * a sidecar's last owner has been released (so the health monitor will not
 * auto-restart it). Renderer turns those signals into Tab state resets so
 * `planSessionOpen` can no longer "jump-to-tab" into a Tab whose underlying
 * session is gone.
 *
 * Pure helpers — no React/Tauri imports — so the cleanup contract is
 * unit-testable without component scaffolding.
 */
import { isPendingSessionId } from '../../shared/constants';
import type { ChatTab, LauncherTab, Tab } from '@/types/tab';

/**
 * Reset Tab fields when the bound session is permanently gone.
 *
 * Intentionally minimal: only the fields a fresh `createNewTab()` would set.
 * `agentDir` is cleared because the Tab returns to launcher view, where the
 * workspace is re-picked. `sidecarConfigDisposition` is reset to the benign
 * launcher default 'push' (the previous push/adopt/pending disposition doesn't
 * survive sidecar shutdown). `isGenerating` / `hasUnread` are also cleared: a permanently
 * gone sidecar can never fire chat:message-complete, so these UI flags
 * (which TabProvider toggles in response to those events) would otherwise
 * stick on a launcher tab and the user would see a misleading "still
 * working" / "unread" badge on a blank canvas. (Codex review suggestion.)
 */
export function resetTabToLauncher(tab: ChatTab): LauncherTab {
  return {
    id: tab.id,
    view: 'launcher',
    title: 'New Tab',
  };
}

/**
 * Whether a Tab is subject to automatic `session:sidecar-terminal` /
 * `session:sidecar-terminal-reconcile` cleanup.
 *
 * - Non-chat tabs, tabs without a `sessionId`, and `pending-*` tabs do not own
 *   a live Rust Session Sidecar.
 * - `coldReadOnly: true` tabs intentionally open persisted history via the warm
 *   Global Node Sidecar WITHOUT registering a Tab-level Rust Sidecar owner
 *   (ISS-016 P1-1 A1). When a background owner (e.g. IM/inbox
 *   `BackgroundCompletion`) finishes on the same `sessionId` and releases the
 *   last Rust owner, Rust broadcasts `session:sidecar-terminal` / `reconcile`;
 *   those events are expected and must NOT kick the user's open read-only
 *   history tab back to Launcher.
 *
 * Note: explicit user session deletion (`terminateTabsForSession`) intentionally
 * bypasses this predicate so deleting a session still closes `coldReadOnly` tabs.
 */
export function isTabSubjectToSidecarTermination(
  tab: Tab,
): tab is ChatTab & { sessionId: string } {
  return (
    tab.view === 'chat' &&
    Boolean(tab.sessionId) &&
    !isPendingSessionId(tab.sessionId) &&
    tab.coldReadOnly !== true
  );
}

/**
 * Apply a single `session:sidecar-terminal` event: clear any live-sidecar Tab
 * whose `sessionId` matches the gone session (`coldReadOnly: true` tabs are
 * preserved because they do not depend on a dedicated Session Sidecar).
 *
 * Returns the same array reference if nothing changed — keeps React's
 * `setTabs(prev => …)` no-op-friendly (a referentially-equal next state
 * means React skips the re-render).
 */
export function applyTerminalSessionToTabs(tabs: readonly Tab[], sessionId: string): Tab[] | readonly Tab[] {
  let changed = false;
  const next = tabs.map((t) => {
    if (isTabSubjectToSidecarTermination(t) && t.sessionId === sessionId) {
      changed = true;
      return resetTabToLauncher(t);
    }
    return t;
  });
  return changed ? next : tabs;
}

/**
 * Apply a reconcile payload (sent on broadcast `Lagged`): keep any Tab whose
 * sessionId is in the live set, reset every other live-sidecar Tab.
 *
 * Pending session ids (`pending-{tabId}`) and `coldReadOnly: true` tabs bypass
 * the live-sidecar set and are always preserved.
 */
export function reconcileTabsToLiveSessions(
  tabs: readonly Tab[],
  liveSessionIds: readonly string[],
): Tab[] | readonly Tab[] {
  const live = new Set(liveSessionIds);
  let changed = false;
  const next = tabs.map((t) => {
    if (!isTabSubjectToSidecarTermination(t)) return t;
    if (live.has(t.sessionId)) return t;
    changed = true;
    return resetTabToLauncher(t);
  });
  return changed ? next : tabs;
}
