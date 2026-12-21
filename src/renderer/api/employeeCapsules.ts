import { useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { isTauriEnvironment } from '@/utils/browserMock';
import { listenWithCleanup } from '@/utils/tauriListen';

export interface Capsule {
  status: 'needs_you' | 'error' | 'working' | 'waiting_agents' | 'waiting_external';
  matterId: string | null;
  count: number;
}

type Snapshot = Record<string, Capsule>;

export function useEmployeeCapsules(employees: unknown) {
  const [snapshot, setSnapshot] = useState<Snapshot>({});
  useEffect(() => {
    if (!isTauriEnvironment()) return;
    let controller: AbortController;
    let retry: ReturnType<typeof setTimeout> | undefined;
    async function start() {
      controller = new AbortController();
      const { signal } = controller;
      let loading = true;
      let dirty = false;
      function reconnect() {
        if (signal.aborted) return;
        controller.abort();
        retry = setTimeout(start, 1000);
      }
      // Invalidation events carry no state. Replay a buffered burst as one fresh
      // read, never publishing an in-flight snapshot overtaken by a change.
      async function refresh() {
        if (signal.aborted) return;
        if (loading) {
          dirty = true;
          return;
        }
        loading = true;
        try {
          do {
            dirty = false;
            const next = await invoke<Snapshot>('cmd_employee_capsules');
            if (signal.aborted) return;
            if (!dirty) setSnapshot(next);
          } while (dirty);
        } catch {
          reconnect();
        } finally {
          loading = false;
        }
      }
      try {
        const listeners = await Promise.all(['session:activity-changed', 'matter:changed'].map(
          (name) => listenWithCleanup(name, () => { void refresh(); }, signal),
        ));
        if (!listeners.every((listener) => listener.isRegistered())) return reconnect();
        loading = false;
        void refresh();
      } catch {
        reconnect();
      }
    }
    void start();
    return () => {
      controller.abort();
      clearTimeout(retry);
    };
  }, [employees]);
  return snapshot;
}
