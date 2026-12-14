// Atomic persistence for per-turn Session Inbox callback metadata (`InboxTurnMeta`).
//
// Why this exists:
// When a target Session is executing an inbox request (`replyBack: true`) and the
// App or Sidecar restarts mid-turn, `network_resume` resumes the unfinished turn
// in a fresh Sidecar process whose in-memory `currentTurnInboxMetas` is empty.
// Persisting `InboxTurnMeta` to disk on turn admission and settling each
// `(fromSessionId, originalMessageId)` once `deliverInboxReply` completes guarantees
// that `send.result` callbacks survive restarts across all 4 runtimes (builtin,
// claude-code, codex, antigravity) without duplicate replays or orphaned files.

import { randomUUID } from 'crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { resolveAgenteamDataDir, resolveAgenteamDataPath } from '../utils/data-root';
import { join } from 'path';
import type { InboxTurnMeta } from './types';

export const INBOX_TURN_META_TTL_MS = 24 * 60 * 60 * 1000;
/** Minimum age (5 min) before an orphan `.tmp` file may be removed during sweep. */
export const INBOX_TURN_META_ORPHAN_TMP_TTL_MS = 5 * 60 * 1000;
const STORE_VERSION = 1;
const STORE_SUBDIR = 'inbox-turn-meta';
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

export interface PersistedInboxTurnMeta extends InboxTurnMeta {
  createdAtMs: number;
}

interface PersistedInboxTurnMetaFile {
  version: typeof STORE_VERSION;
  sessionId: string;
  updatedAtMs: number;
  metas: PersistedInboxTurnMeta[];
}

export function resolveInboxTurnMetaDir(): string {
  return resolveAgenteamDataPath(STORE_SUBDIR);
}

export function resolveEffectiveInboxSessionId(explicitSessionId?: string | null): string | null {
  // Never leak unit tests into the user's real ~/.agenteam directory when
  // Vitest inherits AGENTEAM_SESSION_ID from a host AgenTeam desktop session.
  const hasExplicitDataDir = Boolean(
    process.env.AGENTEAM_DATA_DIR?.trim() ||
    process.env.AGENTEAM_CONFIG_DIR?.trim() ||
    process.env.AGENTEAM_HOME?.trim(),
  );
  if (process.env.VITEST && !hasExplicitDataDir) {
    return null;
  }
  if (hasExplicitDataDir) {
    resolveAgenteamDataDir();
  }
  const raw = (explicitSessionId ?? process.env.AGENTEAM_SESSION_ID ?? '').trim();
  if (!raw || raw === 'global') return null;
  if (!SAFE_SESSION_ID_RE.test(raw) || raw === '.' || raw === '..' || raw.includes('..')) {
    return null;
  }
  return raw;
}

export function getInboxTurnMetaFilePath(sessionId: string): string | null {
  const safeId = resolveEffectiveInboxSessionId(sessionId);
  if (!safeId) return null;
  return join(resolveInboxTurnMetaDir(), `${safeId}.json`);
}

function metaKey(meta: Pick<InboxTurnMeta, 'fromSessionId' | 'originalMessageId'>): string {
  return `${meta.fromSessionId}\u0000${meta.originalMessageId}`;
}

function isValidPersistedMeta(raw: unknown): raw is PersistedInboxTurnMeta {
  if (!raw || typeof raw !== 'object') return false;
  const candidate = raw as Record<string, unknown>;
  return (
    typeof candidate.fromSessionId === 'string' &&
    candidate.fromSessionId.trim().length > 0 &&
    typeof candidate.fromLabel === 'string' &&
    candidate.replyBack === true &&
    typeof candidate.originalMessageId === 'string' &&
    candidate.originalMessageId.trim().length > 0 &&
    typeof candidate.originalSnippet === 'string' &&
    typeof candidate.createdAtMs === 'number' &&
    Number.isFinite(candidate.createdAtMs)
  );
}

function dedupeMetas(metas: readonly PersistedInboxTurnMeta[]): PersistedInboxTurnMeta[] {
  const seen = new Set<string>();
  const result: PersistedInboxTurnMeta[] = [];
  for (const meta of metas) {
    if (!meta.replyBack) continue;
    const key = metaKey(meta);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(meta);
  }
  return result;
}

function unlinkQuietly(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(`[inbox/turn-meta-store] failed to unlink ${filePath}:`, err);
    }
  }
}

function writeAtomicJson(filePath: string, payload: PersistedInboxTurnMetaFile): void {
  const dir = resolveInboxTurnMetaDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    unlinkQuietly(tmpPath);
    throw err;
  }
}

function readRawFile(
  filePath: string,
  nowMs: number,
): { metas: PersistedInboxTurnMeta[]; needsRewrite: boolean } {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { metas: [], needsRewrite: false };
    }
    console.warn(`[inbox/turn-meta-store] failed to read ${filePath}:`, err);
    return { metas: [], needsRewrite: false };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    console.warn(`[inbox/turn-meta-store] corrupt JSON in ${filePath}, discarding:`, err);
    unlinkQuietly(filePath);
    return { metas: [], needsRewrite: false };
  }

  if (!parsed || typeof parsed !== 'object') {
    console.warn(`[inbox/turn-meta-store] invalid root payload in ${filePath}, discarding`);
    unlinkQuietly(filePath);
    return { metas: [], needsRewrite: false };
  }

  const record = parsed as Record<string, unknown>;
  if (record.version !== STORE_VERSION || !Array.isArray(record.metas)) {
    console.warn(`[inbox/turn-meta-store] unsupported schema in ${filePath}, discarding`);
    unlinkQuietly(filePath);
    return { metas: [], needsRewrite: false };
  }

  const valid: PersistedInboxTurnMeta[] = [];
  let droppedAny = false;
  for (const item of record.metas) {
    if (!isValidPersistedMeta(item)) {
      droppedAny = true;
      continue;
    }
    if (nowMs - item.createdAtMs > INBOX_TURN_META_TTL_MS) {
      droppedAny = true;
      continue;
    }
    valid.push(item);
  }

  const deduped = dedupeMetas(valid);
  const needsRewrite = droppedAny || deduped.length !== record.metas.length;
  return { metas: deduped, needsRewrite };
}

/**
 * Load all unexpired persisted `InboxTurnMeta` entries for `sessionId`.
 * Automatically prunes expired/corrupt entries and deletes empty files.
 */
export function loadPersistedInboxTurnMetas(
  explicitSessionId?: string | null,
  nowMs: number = Date.now(),
): PersistedInboxTurnMeta[] {
  const safeId = resolveEffectiveInboxSessionId(explicitSessionId);
  if (!safeId) return [];
  const filePath = getInboxTurnMetaFilePath(safeId);
  if (!filePath) return [];

  const { metas, needsRewrite } = readRawFile(filePath, nowMs);
  if (needsRewrite) {
    if (metas.length === 0) {
      unlinkQuietly(filePath);
    } else {
      try {
        writeAtomicJson(filePath, {
          version: STORE_VERSION,
          sessionId: safeId,
          updatedAtMs: nowMs,
          metas,
        });
      } catch (err) {
        console.warn(`[inbox/turn-meta-store] failed to rewrite pruned file ${filePath}:`, err);
      }
    }
  }
  return metas;
}

/**
 * Atomically persist a single `replyBack: true` `InboxTurnMeta` for `sessionId`,
 * merging with any existing unexpired entries in order (deduped by
 * `(fromSessionId, originalMessageId)`).
 */
export function persistInboxTurnMeta(
  meta: InboxTurnMeta | null | undefined,
  explicitSessionId?: string | null,
  nowMs: number = Date.now(),
): void {
  if (!meta?.replyBack) return;
  const safeId = resolveEffectiveInboxSessionId(explicitSessionId);
  if (!safeId) return;
  const filePath = getInboxTurnMetaFilePath(safeId);
  if (!filePath) return;

  const { metas: existing } = readRawFile(filePath, nowMs);
  const entry: PersistedInboxTurnMeta = {
    ...meta,
    createdAtMs:
      typeof meta.createdAtMs === 'number' && Number.isFinite(meta.createdAtMs)
        ? meta.createdAtMs
        : nowMs,
  };
  const merged = dedupeMetas([...existing, entry]);
  try {
    writeAtomicJson(filePath, {
      version: STORE_VERSION,
      sessionId: safeId,
      updatedAtMs: nowMs,
      metas: merged,
    });
  } catch (err) {
    console.warn(`[inbox/turn-meta-store] failed to persist meta for ${safeId}:`, err);
  }
}

/**
 * Atomically remove only the settled `(fromSessionId, originalMessageId)` entries
 * from disk, preserving any newly appended entries that arrived during the turn.
 */
export function settlePersistedInboxTurnMetas(
  settledMetas: readonly Pick<InboxTurnMeta, 'fromSessionId' | 'originalMessageId'>[],
  explicitSessionId?: string | null,
  nowMs: number = Date.now(),
): void {
  if (settledMetas.length === 0) return;
  const safeId = resolveEffectiveInboxSessionId(explicitSessionId);
  if (!safeId) return;
  const filePath = getInboxTurnMetaFilePath(safeId);
  if (!filePath || !existsSync(filePath)) return;

  const settledKeys = new Set(settledMetas.map(metaKey));
  const { metas: existing } = readRawFile(filePath, nowMs);
  const remaining = existing.filter((item) => !settledKeys.has(metaKey(item)));

  if (remaining.length === 0) {
    unlinkQuietly(filePath);
    return;
  }

  try {
    writeAtomicJson(filePath, {
      version: STORE_VERSION,
      sessionId: safeId,
      updatedAtMs: nowMs,
      metas: remaining,
    });
  } catch (err) {
    console.warn(`[inbox/turn-meta-store] failed to settle metas for ${safeId}:`, err);
  }
}

/** Delete the persisted meta file for a deleted/archived/reset session. */
export function clearPersistedInboxTurnMetas(explicitSessionId?: string | null): void {
  const safeId = resolveEffectiveInboxSessionId(explicitSessionId);
  if (!safeId) return;
  const filePath = getInboxTurnMetaFilePath(safeId);
  if (!filePath) return;
  unlinkQuietly(filePath);
}

/**
 * Low-frequency background sweep (scheduled by Global Sidecar maintenance,
 * outside the `POST /sessions/reconcile-stale` hot path) to drop expired
 * (>24h TTL) or corrupt files and stale (>5min) orphan temp files.
 */
export function pruneExpiredPersistedInboxTurnMetas(nowMs: number = Date.now()): number {
  const dir = resolveInboxTurnMetaDir();
  if (!existsSync(dir)) return 0;

  let removedCount = 0;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    console.warn('[inbox/turn-meta-store] failed to scan persistence dir:', err);
    return 0;
  }

  for (const name of entries) {
    const fullPath = join(dir, name);
    if (name.endsWith('.tmp')) {
      try {
        const stat = statSync(fullPath);
        if (nowMs - stat.mtimeMs <= INBOX_TURN_META_ORPHAN_TMP_TTL_MS) {
          continue;
        }
      } catch {
        continue;
      }
      unlinkQuietly(fullPath);
      removedCount += 1;
      continue;
    }
    if (!name.endsWith('.json')) continue;
    const { metas, needsRewrite } = readRawFile(fullPath, nowMs);
    if (metas.length === 0) {
      unlinkQuietly(fullPath);
      removedCount += 1;
    } else if (needsRewrite) {
      const sessionId = name.slice(0, -'.json'.length);
      try {
        writeAtomicJson(fullPath, {
          version: STORE_VERSION,
          sessionId,
          updatedAtMs: nowMs,
          metas,
        });
      } catch (err) {
        console.warn(`[inbox/turn-meta-store] failed to rewrite pruned ${fullPath}:`, err);
      }
    }
  }
  return removedCount;
}
