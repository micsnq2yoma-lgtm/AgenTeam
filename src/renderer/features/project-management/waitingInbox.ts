import { useEffect, useState, useReducer } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listenWithCleanup } from '@/utils/tauriListen';
import { isTauriEnvironment } from '@/utils/browserMock';
import type { MatterDecision, MatterRecord } from '../../../shared/types/matter';

export interface Block {
  sessionId: string;
  turnId: string;
  generation: number;
  requestId: string;
  kind: 'permission' | 'ask-user-question' | 'enter-plan-mode' | 'exit-plan-mode';
}
type Row = { key: string; matter: MatterRecord; decision?: MatterDecision } | { key: string; block: Block };
export const requestKey = (b: Block) =>
  JSON.stringify([b.sessionId, b.generation, b.turnId, b.requestId, b.kind]);
function boundRequest(decision: MatterDecision) {
  const kind =
    (decision as MatterDecision & { requestKind?: Block['kind'] }).requestKind ??
    (decision.kind === 'runtime_question' ? 'ask-user-question' : undefined);
  return (
    kind &&
    requestKey({
      kind,
      sessionId: decision.sourceSessionId,
      generation: decision.sourceGeneration,
      turnId: decision.sourceTurnId,
      requestId: decision.requestId,
    })
  );
}
export const decisionKey = (m: MatterRecord, d: MatterDecision) => JSON.stringify([m.id, d.decisionId]);

export function buildInbox(
  matters: readonly MatterRecord[],
  blocks: Block[],
  delays: Map<string, number>,
  now: number,
) {
  const active: Row[] = [],
    later: Row[] = [];
  const covered = new Set<string>(),
    votes = new Set<string>(),
    decisions = new Set<string>();
  const other: { matter: MatterRecord; agents: number; reasons: string[] }[] = [];
  for (const matter of matters) {
    if (matter.confidenceTier !== 'confirmed' || !['needs_me', 'in_progress'].includes(matter.status))
      continue;
    const agentIds = new Set<string>();
    const reasons: string[] = [];
    for (const wait of matter.waitingOn ?? []) {
      if (wait.kind === 'agent') agentIds.add(JSON.stringify([wait.targetSessionId, wait.ref]));
      else if (wait.kind !== 'user') reasons.push(wait.reason);
    }
    if (agentIds.size || reasons.length) other.push({ matter, agents: agentIds.size, reasons });
    const bucket = (matter.snoozedUntilMs ?? 0) > now ? later : active;
    const before = active.length;
    for (const decision of matter.decisions) {
      if (decision.status !== 'pending' && decision.status !== 'confirming') continue;
      const key = decisionKey(matter, decision);
      if (decisions.has(key)) continue;
      decisions.add(key);

      const request = boundRequest(decision);
      let target = bucket;
      if (request) {
        if (covered.has(request)) continue;
        covered.add(request);
        if ((delays.get(request) ?? 0) > now) target = later;
      }
      target.push({ key, matter, decision });
    }
    if ((matter as MatterRecord & { awaitingAcceptance?: boolean }).awaitingAcceptance)
      bucket.push({ key: JSON.stringify([matter.id]), matter });
    if (active.length > before) votes.add('m:' + matter.id);
  }
  for (const block of blocks) {
    const key = requestKey(block);
    if (covered.has(key)) continue;
    covered.add(key);
    const deferred = (delays.get(key) ?? 0) > now;
    (deferred ? later : active).push({ key, block });
    if (!deferred) votes.add('s:' + block.sessionId);
  }
  return { active, later, other, alertCount: votes.size };
}

const delays = new Map<string, number>();
const changed = 'project-inbox-delay';
export async function snooze(row: Row, restore: boolean) {
  const until = restore ? null : Date.now() + 3600000;
  if ('matter' in row) {
    const inherited = row.decision && boundRequest(row.decision);
    if (restore && inherited && delays.delete(inherited)) {
      window.dispatchEvent(new Event(changed));
      if (!row.matter.snoozedUntilMs) return;
    }
    await invoke('cmd_matter_snooze', {
      input: { id: row.matter.id, expectedRevision: row.matter.revision, snoozedUntilMs: until },
    });
  } else {
    if (until) delays.set(row.key, until);
    else delays.delete(row.key);
    window.dispatchEvent(new Event(changed));
  }
}

export function useWaitingInbox(matters: readonly MatterRecord[]) {
  const [blocks, setBlocks] = useState<Block[]>([]);
  const [now, setNow] = useState(Date.now);
  const [revision, invalidate] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const control = new AbortController();
    let requestVersion = 0;
    const tick = () => {
      setNow(Date.now());
      invalidate();
    };
    const refresh = async () => {
      const version = ++requestVersion;
      try {
        const rows = await invoke<Block[]>('cmd_matter_list', { interactiveOnly: true });
        if (version !== requestVersion || control.signal.aborted || !Array.isArray(rows)) return;
        setBlocks(rows);
        tick();
      } catch {
        /* Sidecar may still be starting. */
      }
    };
    window.addEventListener(changed, tick);
    if (isTauriEnvironment()) {
      void listenWithCleanup('matter:interactive', refresh, control.signal);
      void listenWithCleanup('session:activity-changed', refresh, control.signal);
      void refresh();
      window.addEventListener('focus', refresh);
    }
    return () => {
      control.abort();
      window.removeEventListener('focus', refresh);
      window.removeEventListener(changed, tick);
    };
  }, []);
  useEffect(() => {
    const time = Date.now();
    let next = Infinity;
    for (const [key, until] of delays) {
      if (until <= time) delays.delete(key);
      else next = Math.min(next, until);
    }
    for (const m of matters)
      if (m.snoozedUntilMs && m.snoozedUntilMs > time) next = Math.min(next, m.snoozedUntilMs);

    if (matters.some((m) => m.snoozedUntilMs && m.snoozedUntilMs > now && m.snoozedUntilMs <= time))
      setNow(time);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(2147483647, next - time));
    return () => window.clearTimeout(timer);
  }, [matters, now, revision]);
  return buildInbox(matters, blocks, delays, now);
}
