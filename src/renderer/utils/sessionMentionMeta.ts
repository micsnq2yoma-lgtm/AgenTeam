/**
 * Reactive metadata store for resolving `@Session-id:<id>` tokens to human-readable
 * Agent names and owning Team names across message bubbles, queued previews, and composer chips.
 *
 * Resolution precedence:
 *   1. Persistent Agent record (`EmployeeRecord.name`, matched by `activeSessionId`,
 *      `archivedSessionIds`, or `id`)
 *   2. Session metadata (`SessionMetadata.title`)
 *   3. Graceful fallback: compact 8-char short ID (`formatShortSessionId`)
 */

import { useEffect, useSyncExternalStore } from 'react';

import { getSessions, type SessionMetadata } from '@/api/sessionClient';
import { listEmployees, type EmployeeRecord } from '@/config/services/employeeService';
import { CUSTOM_EVENTS } from '../../shared/constants';
import { formatShortSessionId } from '../../shared/sessionMentions';
import { normalizeWorkspacePathIdentity } from '../../shared/workspacePath';

export interface SessionMentionTeamHint {
  agentId?: string;
  path: string;
  name: string;
}

export interface ResolvedSessionMentionMeta {
  sessionId: string;
  name: string;
  teamName?: string;
  source: 'employee' | 'session' | 'fallback';
}

export interface SessionMentionMetaSeed {
  sessionId: string;
  name: string;
  teamName?: string;
  source?: 'employee' | 'session';
}

const CACHE_TTL_MS = 15_000;

const metaCache = new Map<string, ResolvedSessionMentionMeta>();
const fallbackCache = new Map<string, ResolvedSessionMentionMeta>();
const listeners = new Set<() => void>();
const knownTeamHints: SessionMentionTeamHint[] = [];

let lastFetchedAt = 0;
let inFlightFetch: Promise<void> | null = null;
let cacheVersion = 0;

function emitChange(): void {
  cacheVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getVersionSnapshot(): number {
  return cacheVersion;
}

function pathBasename(path: string): string {
  const parts = path.split(/[/\\]+/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function resolveTeamNameFromHints(
  hints: readonly SessionMentionTeamHint[],
  options: { agentId?: string; workspacePath?: string },
): string | undefined {
  if (options.agentId) {
    const byAgent = hints.find((hint) => hint.agentId === options.agentId);
    if (byAgent?.name.trim()) return byAgent.name.trim();
  }
  if (options.workspacePath) {
    const normalized = normalizeWorkspacePathIdentity(options.workspacePath);
    const byPath = hints.find(
      (hint) => normalizeWorkspacePathIdentity(hint.path) === normalized,
    );
    if (byPath?.name.trim()) return byPath.name.trim();
    const base = pathBasename(options.workspacePath).trim();
    if (base) return base;
  }
  return undefined;
}

function mergeTeamHints(hints?: readonly SessionMentionTeamHint[]): void {
  if (!hints || hints.length === 0) return;
  knownTeamHints.length = 0;
  for (const hint of hints) {
    if (!hint.path && !hint.agentId) continue;
    knownTeamHints.push(hint);
  }
}

function getFallbackMeta(sessionId: string): ResolvedSessionMentionMeta {
  let cached = fallbackCache.get(sessionId);
  if (!cached) {
    cached = {
      sessionId,
      name: formatShortSessionId(sessionId),
      source: 'fallback',
    };
    fallbackCache.set(sessionId, cached);
  }
  return cached;
}

/** Return cached metadata for `sessionId` when known (excluding fallback). */
export function getCachedSessionMentionMeta(
  sessionId: string,
): ResolvedSessionMentionMeta | null {
  return metaCache.get(sessionId) ?? null;
}

/** Resolve metadata synchronously from cache, falling back to a compact short ID. */
export function resolveSessionMentionMeta(
  sessionId: string,
): ResolvedSessionMentionMeta {
  return metaCache.get(sessionId) ?? getFallbackMeta(sessionId);
}

/** Seed known metadata (e.g. immediately when picked in the `@` mention popover). */
export function seedSessionMentionMeta(
  entries: readonly SessionMentionMetaSeed[],
): void {
  let changed = false;
  for (const entry of entries) {
    const id = entry.sessionId.trim();
    const name = entry.name.trim();
    if (!id || !name) continue;
    const teamName = entry.teamName?.trim() || undefined;
    const nextSource = entry.source ?? 'session';
    const prev = metaCache.get(id);
    // Keep higher-precedence employee name unless updated by employee record or name changed
    if (prev && prev.source === 'employee' && nextSource !== 'employee') {
      if (!prev.teamName && teamName) {
        metaCache.set(id, { ...prev, teamName });
        changed = true;
      }
      continue;
    }
    if (
      !prev ||
      prev.name !== name ||
      prev.teamName !== teamName ||
      prev.source !== nextSource
    ) {
      metaCache.set(id, { sessionId: id, name, teamName, source: nextSource });
      changed = true;
    }
  }
  if (changed) emitChange();
}

function ingestRecords(
  employees: readonly EmployeeRecord[],
  sessions: readonly SessionMetadata[],
  hints: readonly SessionMentionTeamHint[],
): void {
  let changed = false;

  const sessionById = new Map<string, SessionMetadata>();
  for (const session of sessions) {
    if (session?.id) sessionById.set(session.id, session);
  }

  // First ingest sessions (lower precedence than employee names)
  for (const session of sessions) {
    const id = session?.id?.trim();
    const title = session?.title?.trim();
    if (!id || !title) continue;
    const teamName = resolveTeamNameFromHints(hints, {
      workspacePath: session.agentDir,
    });
    const prev = metaCache.get(id);
    if (prev?.source === 'employee') continue;
    if (
      !prev ||
      prev.name !== title ||
      prev.teamName !== teamName ||
      prev.source !== 'session'
    ) {
      metaCache.set(id, {
        sessionId: id,
        name: title,
        teamName,
        source: 'session',
      });
      changed = true;
    }
  }

  // Then ingest employees (highest precedence for active, archived, and direct IDs)
  for (const emp of employees) {
    const name = emp?.name?.trim();
    if (!name) continue;
    const linkedSession =
      sessionById.get(emp.activeSessionId) ??
      emp.archivedSessionIds
        ?.map((sid) => sessionById.get(sid))
        .find((s): s is SessionMetadata => Boolean(s));
    const teamName = resolveTeamNameFromHints(hints, {
      agentId: emp.teamAgentId,
      workspacePath: linkedSession?.agentDir,
    });

    const targetIds = new Set<string>();
    if (emp.id?.trim()) targetIds.add(emp.id.trim());
    if (emp.activeSessionId?.trim()) targetIds.add(emp.activeSessionId.trim());
    if (Array.isArray(emp.archivedSessionIds)) {
      for (const sid of emp.archivedSessionIds) {
        if (sid?.trim()) targetIds.add(sid.trim());
      }
    }

    for (const id of targetIds) {
      const prev = metaCache.get(id);
      if (
        !prev ||
        prev.name !== name ||
        prev.teamName !== teamName ||
        prev.source !== 'employee'
      ) {
        metaCache.set(id, {
          sessionId: id,
          name,
          teamName,
          source: 'employee',
        });
        changed = true;
      }
    }
  }

  if (changed) emitChange();
}

/**
 * Lazily fetch employees + sessions once (coalescing concurrent callers and respecting TTL)
 * so historical messages or pasted `@Session-id:<id>` tokens resolve to Agent names.
 */
export function ensureSessionMentionMetaLoaded(
  sessionId?: string,
  teamHints?: readonly SessionMentionTeamHint[],
): Promise<void> {
  mergeTeamHints(teamHints);
  const now = Date.now();
  const hasCached = sessionId ? metaCache.has(sessionId) : metaCache.size > 0;
  if (hasCached && now - lastFetchedAt < CACHE_TTL_MS) {
    return Promise.resolve();
  }
  if (inFlightFetch) {
    return inFlightFetch;
  }
  // Avoid hammering storage when an unknown/deleted ID was already checked recently.
  if (lastFetchedAt > 0 && now - lastFetchedAt < CACHE_TTL_MS) {
    return Promise.resolve();
  }

  const hintsSnapshot = [...knownTeamHints];
  inFlightFetch = Promise.allSettled([listEmployees(), getSessions()])
    .then(([empRes, sessRes]) => {
      const employees =
        empRes.status === 'fulfilled' && Array.isArray(empRes.value)
          ? empRes.value
          : [];
      const sessions =
        sessRes.status === 'fulfilled' && Array.isArray(sessRes.value)
          ? sessRes.value
          : [];
      lastFetchedAt = Date.now();
      ingestRecords(employees, sessions, hintsSnapshot);
    })
    .catch(() => {
      lastFetchedAt = Date.now();
    })
    .finally(() => {
      inFlightFetch = null;
    });

  return inFlightFetch;
}

/** Subscribe to the latest resolved metadata for a single `sessionId`. */
export function useSessionMentionMeta(
  sessionId: string,
  teamHints?: readonly SessionMentionTeamHint[],
): ResolvedSessionMentionMeta {
  useSyncExternalStore(subscribe, getVersionSnapshot, getVersionSnapshot);

  useEffect(() => {
    if (!sessionId) return;
    void ensureSessionMentionMetaLoaded(sessionId, teamHints);
  }, [sessionId, teamHints]);

  return resolveSessionMentionMeta(sessionId);
}

/** Subscribe to cache updates (for components resolving multiple session IDs at once). */
export function useSessionMentionMetaVersion(): number {
  return useSyncExternalStore(subscribe, getVersionSnapshot, getVersionSnapshot);
}

if (typeof window !== 'undefined') {
  window.addEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, (event: Event) => {
    const detail = (event as CustomEvent<{ sessionId?: string; title?: string } | undefined>).detail;
    const renamedSessionId = detail?.sessionId?.trim();
    const renamedTitle = detail?.title?.trim();
    lastFetchedAt = 0;
    if (renamedSessionId && renamedTitle) {
      const existing = metaCache.get(renamedSessionId);
      metaCache.set(renamedSessionId, {
        sessionId: renamedSessionId,
        name: renamedTitle,
        teamName: existing?.teamName,
        source: existing?.source ?? 'session',
      });
      emitChange();
    }
  });
}

/** Reset module-level caches between unit tests. */
export function resetSessionMentionMetaCacheForTests(): void {
  metaCache.clear();
  fallbackCache.clear();
  knownTeamHints.length = 0;
  lastFetchedAt = 0;
  inFlightFetch = null;
  emitChange();
}
