import { useEffect, useState } from 'react';

import { useTabCoreStateOptional } from '@/context/TabContext';
import {
  BACKGROUND_TASK_STATUS_EVENT,
  getBackgroundTaskStatus,
  isTerminalStatus,
  type BackgroundTaskTerminalStatus,
} from '@/utils/backgroundTaskStatus';

/**
 * Terminal status of a background task (SDK sub-agent or `run_in_background`
 * shell command), keyed by its toolUseId. Comes solely from the SDK's
 * task notification, held in the Session-scoped `backgroundTaskStatus` module
 * (which also hydrates it from history), so a notification that arrived before
 * mount — or before a reload — is still seen. `null` while the task runs or
 * when `toolUseId` is null.
 */
export function useBackgroundTaskTerminalStatus(
  toolUseId: string | null,
): BackgroundTaskTerminalStatus | null {
  const tabState = useTabCoreStateOptional();
  const sessionId = tabState?.sessionId ?? null;
  const [status, setStatus] = useState<BackgroundTaskTerminalStatus | null>(null);

  useEffect(() => {
    if (!toolUseId) return;
    const existing = getBackgroundTaskStatus(toolUseId, sessionId);
    const rafId = requestAnimationFrame(() => setStatus(isTerminalStatus(existing) ? existing : null));
    const handler = (e: Event) => {
      const detail = (e as CustomEvent).detail;
      if ((detail.sessionId ?? null) !== sessionId) return;
      // Match strictly by toolUseId — the module and the server both resolve
      // taskId→toolUseId before dispatching.
      if (detail.toolUseId === toolUseId) {
        cancelAnimationFrame(rafId);
        setStatus(isTerminalStatus(detail.status) ? detail.status : null);
      }
    };
    window.addEventListener(BACKGROUND_TASK_STATUS_EVENT, handler);
    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener(BACKGROUND_TASK_STATUS_EVENT, handler);
    };
  }, [toolUseId, sessionId]);

  return toolUseId ? status : null;
}
