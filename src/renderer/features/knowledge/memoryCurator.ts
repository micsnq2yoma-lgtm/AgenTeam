import { invoke } from '@tauri-apps/api/core';

export interface CuratorPolicy {
  localRulesOnly: boolean;
  kb: string | null;
  provider: string;
  model: string;
  timezone: string;
  dailyBudget: number;
  outputCap: number;
}

interface Revision {
  refs: Record<string, string>;
  text: string;
  rev: string;
  userLocked: boolean;
  at: number;
}

export interface MemoryRound {
  roundId: string;
  at: number;
  changes: { id: string; kind: 'fact' | 'entity' | 'review'; before: Revision | null; after: Revision }[];
  reserved: number;
  settled: number | null;
  examined: number;
  deferred: string | null;
}

export interface MemoryUndoReceipt {
  undone: string[];
  skippedUserLocked: string[];
  missing: string[];
  conflicts: string[];
  at: number;
}

function command<T>(request: Record<string, unknown>) {
  return invoke<T>('cmd_memory_curator', { request });
}

export const memoryCurator = {
  configure: (policy: CuratorPolicy) => command<{ ok: true }>({ action: 'configure', policy }),
  run: () => command<MemoryRound>({ action: 'run' }),
  history: () => command<{
    policy: CuratorPolicy;
    used: number;
    rounds: MemoryRound[];
    receipts: Record<string, MemoryUndoReceipt>;
    archives: Record<string, { at: number; summary: string; revision: string; purged: boolean }>;
  }>({ action: 'history' }),
  edit: (id: string, text: string) => command<{ ok: true }>({ action: 'edit', id, text }),
  undo: (roundId: string, item?: string) =>
    command<MemoryUndoReceipt>({ action: 'undo', roundId, item }),
  retain: (id: string, enabled: boolean) => command<{ ok: true }>({ action: 'retain', id, enabled }),
  readLease: (id: string) => command<{ until: number }>({ action: 'readLease', id }),
  restore: (id: string) => command<{ ok: true }>({ action: 'restore', id }),
};
