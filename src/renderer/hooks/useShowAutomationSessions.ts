import { useSyncExternalStore } from 'react';

import {
  getShowAutomationSessions,
  setShowAutomationSessions,
  subscribeShowAutomationSessions,
  toggleShowAutomationSessions,
} from '@/utils/globalSidebarPreference';

const getServerSnapshot = () => false;

/**
 * Subscribe to the single app-wide "show automation sessions" preference
 * stored in `agenteam.globalSidebar.v1`.
 */
export function useShowAutomationSessions(): boolean {
  return useSyncExternalStore(
    subscribeShowAutomationSessions,
    getShowAutomationSessions,
    getServerSnapshot,
  );
}

export { setShowAutomationSessions, toggleShowAutomationSessions };
