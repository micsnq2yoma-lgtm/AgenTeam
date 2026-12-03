import { useEffect, useState } from 'react';
import type { TabApiContextValue } from '../context/TabContext';

/** Poll only the active ACP generation; a closed/reopened Tab rebuilds from the owner. */
export function useEffectivePermissionMode(
  enabled: boolean, sessionId: string | null | undefined, desired: string,
  running: boolean, apiGet: TabApiContextValue['apiGet'],
): string | null | undefined {
  const [snapshot, setSnapshot] = useState<{ sessionId: string; mode: string | null }>();
  useEffect(() => {
    if (!enabled || !sessionId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      let retry = running;
      try {
        const current = await apiGet<{ effectivePermissionMode?: string }>('/api/session/config', { signal: controller.signal });
        if (controller.signal.aborted) return;
        const mode = current.effectivePermissionMode ?? null;
        setSnapshot({ sessionId, mode });
        retry ||= mode !== null && mode !== desired;
      } catch {
        if (controller.signal.aborted) return;
        retry = running;
      }
      if (retry) timer = setTimeout(() => { void read(); }, 1000);
    };
    void read();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [enabled, sessionId, desired, running, apiGet]);
  if (!enabled) return undefined;
  return snapshot && snapshot.sessionId === sessionId ? snapshot.mode : null;
}
