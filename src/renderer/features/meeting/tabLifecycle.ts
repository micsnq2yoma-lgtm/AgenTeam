import { detachChatTabResources } from '@/features/chat/tabLifecycle';
import { meetingDrafts } from './meetingDrafts';
import type { MeetingTab } from '@/features/meeting/tabContract';
import type { BuiltinTabCloseReason } from '@/tab-workspace/builtinComposition';
import type { TabLifecycleAdapter } from '@/tab-workspace/useTabCloseController';

export interface MeetingLifecycleDependencies {
  startBackgroundCompletion: (sessionId: string) => Promise<{ started: boolean }>;
  stopSseProxy: (tabId: string) => Promise<unknown>;
  releaseTabSession: (sessionId: string, tabId: string) => Promise<unknown>;
  stopLegacyTabSidecar: (tabId: string) => Promise<unknown>;
  log: (message: string, error?: unknown) => void;
}

/**
 * Meeting tabs share the exact same Session sidecar + SSE lifecycle as Chat
 * tabs (background handoff -> SSE stop -> exact owner release with legacy
 * fallback), without file-edit flush prompts.
 */
export function createMeetingTabLifecycle(
  deps: MeetingLifecycleDependencies,
): TabLifecycleAdapter<MeetingTab, BuiltinTabCloseReason> {
  return {
    afterDetach: async (tab, reason) => {
      // The single-page shell replaces the tab on navigation. Only the
      // resident session survives; the outgoing tab still releases its owner.
      if (reason !== 'replaced') meetingDrafts.delete(tab.sessionId);
      if (tab.id !== tab.sessionId) meetingDrafts.delete(tab.id);
      await detachChatTabResources(tab, deps);
    },
  };
}
