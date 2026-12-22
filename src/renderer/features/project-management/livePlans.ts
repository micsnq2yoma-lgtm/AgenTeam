import { cleanTitle } from './conversationRows';
import { invoke } from '@tauri-apps/api/core';
import { useEffect, useSyncExternalStore } from 'react';

interface Plan {
  sessionId: string;
  turnId: string;
  teamId: string;
  progress: string;
  excerpt: string;
}
const listeners = new Set<() => void>();
let rows: Plan[] = [];
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const snapshot = () => rows;
export function useLivePlans() {
  return useSyncExternalStore(subscribe, snapshot);
}

// Only running tabs publish counters. The host checks the current turn, including undo suppression.
export function usePublishPlan(
  sessionId: string | null,
  active: boolean,
  todos: readonly { status: string }[] | null,
  excerpt: string,
) {
  useEffect(() => {
    if (!sessionId || !active || !todos || todos.length < 2 || !todos.some((t) => t.status === 'in_progress'))
      return;
    let disposed = false;
    let row: Plan | undefined;
    const progress = todos.filter((t) => t.status === 'completed').length + 1 + '/' + todos.length;
    void invoke<{ teamId: string; turnId: string } | null>('cmd_matter_plan_source', { sessionId })
      .then((proof) => {
        if (disposed || !proof) return;
        row = { ...proof, sessionId, progress, excerpt: cleanTitle(excerpt) };
        rows = [...rows, row];
        listeners.forEach((fn) => fn());
      })
      .catch(() => {
        /* No verified turn. */
      });
    return () => {
      disposed = true;
      if (row) {
        rows = rows.filter((r) => r !== row);
        listeners.forEach((fn) => fn());
      }
    };
  }, [sessionId, active, todos, excerpt]);
}
