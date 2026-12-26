// ISS-027-03 Session Inbox delivery guard: archived-session protection,
// late-reply ownership checks, durable in-flight registry and cross-process
// reset lease. Pure Node (no Electron/UI dependencies) so both the TS admin
// handler / reply dispatcher and tests exercise the same real disk state.
//
// Safety rules:
// - Never read the real ~/.agenteam directory from unit tests unless an
//   explicit data-root env var or options.homeDir is provided.
// - Local internal sessions may collaborate across teams. An explicit
//   expectedOwnerEmployeeId only validates the active target binding.
// - A tombstoned session stays rejected (SESSION_DELETED) even when a roster
//   rescue keeps it visible; this module never clears tombstones or history.

import { isInboxResultMode, type InboxResultMode } from '../../shared/inboxResultMode';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveAgenteamDataDir } from '../utils/data-root';

export interface InboxGuardOptions {
  homeDir?: string;
  nowMs?: number;
  lockTimeoutMs?: number;
  /** Reset lease duration and heartbeat interval; tests may shorten. */
  leaseMs?: number;
  heartbeatMs?: number;
  pendingTtlMs?: number;
  historyRetentionMs?: number;
}

let registrationReadMissingTestHook: ((messageId: string) => void) | null = null;
let registrationPreLockTestHook: ((messageId: string) => void) | null = null;
let registrationAfterLockAcquiredTestHook: ((messageId: string) => void) | null = null;
let initialRecordPublishTestHook:
  | ((info: { messageId: string; filePath: string; tmpPath: string }) => void)
  | null = null;

/** Deterministic test-only pause seam after a registration read found no record. */
export function __setInboxRegistrationReadMissingHookForTest(
  hook: ((messageId: string) => void) | null,
): void {
  if (!process.env.VITEST) {
    throw new Error('__setInboxRegistrationReadMissingHookForTest is only available in tests');
  }
  registrationReadMissingTestHook = hook;
}

/** Deterministic test-only pause seam after the early read missed and before lock acquisition. */
export function __setInboxRegistrationPreLockHookForTest(
  hook: ((messageId: string) => void) | null,
): void {
  if (!process.env.VITEST) {
    throw new Error('__setInboxRegistrationPreLockHookForTest is only available in tests');
  }
  registrationPreLockTestHook = hook;
}

/** Deterministic test-only pause seam after an employee lock is acquired and before the second read. */
export function __setInboxRegistrationAfterLockAcquiredHookForTest(
  hook: ((messageId: string) => void) | null,
): void {
  if (!process.env.VITEST) {
    throw new Error('__setInboxRegistrationAfterLockAcquiredHookForTest is only available in tests');
  }
  registrationAfterLockAcquiredTestHook = hook;
}

/** Deterministic test-only fault seam after temp write and before link publication. */
export function __setInboxInitialRecordPublishHookForTest(
  hook: ((info: { messageId: string; filePath: string; tmpPath: string }) => void) | null,
): void {
  if (!process.env.VITEST) {
    throw new Error('__setInboxInitialRecordPublishHookForTest is only available in tests');
  }
  initialRecordPublishTestHook = hook;
}

export interface PendingInboxRequest {
  messageId: string;
  fromSessionId: string | null;
  toSessionId: string;
  direction: 'inbound' | 'outbound';
  expectsReply: boolean;
  state: 'pending_dispatch' | 'awaiting_reply';
  createdAtMs: number;
  source: 'registry' | 'turn-meta';
}

export interface SessionArchivedOwner {
  employeeId: string;
  employeeName: string;
  teamAgentId: string;
  activeSessionId: string;
}

export interface SessionOwnership {
  sessionId: string;
  status: 'active' | 'archived' | 'unknown';
  activeOwner?: SessionArchivedOwner;
  activeOwners: SessionArchivedOwner[];
  archivedOwners: SessionArchivedOwner[];
  deleted: boolean;
  authorized: boolean;
  /** Explicit SessionMetadata id conflicts with the employee record (missing fields never conflict). */
  metadataConflict?: boolean;
}

export interface InboxCallerIdentity {
  kind: 'external-cli' | 'internal-session' | 'reply';
  sessionId?: string;
  expectedOwnerEmployeeId?: string;
}

export type InboxRequestState =
  | 'pending_dispatch'
  | 'awaiting_reply'
  | 'replied'
  | 'needs_check'
  | 'accepted_no_reply'
  | 'late_dropped'
  | 'session_gone'
  | 'failed'
  | 'rejected'
  | 'expired';

interface RequestPayload {
  promptHash?: string;
  resultMode?: InboxResultMode;
}

export interface InboxRequestRecord extends RequestPayload {
  /** Independent of the reply/reset lifecycle (awaiting_reply can be uncertain). */
  admission?: 'accepted' | 'failed' | 'admission_unconfirmed';
  version: 1;
  messageId: string;
  fromSessionId: string | null;
  toSessionId: string;
  sourceKind: 'internal-session' | 'external-cli';
  replyBack: boolean;
  state: InboxRequestState;
  createdAtMs: number;
  updatedAtMs: number;
  dispatchedAtMs?: number;
  settledAtMs?: number;
  reason?: string;
  targetOwner: { employeeId: string; teamAgentId: string; activeSessionId: string } | null;
  callerOwner: { employeeId: string; teamAgentId: string; activeSessionId: string } | null;
  events: Array<{ state: string; atMs: number; reason?: string }>;
}

export interface InboxRotationLease {
  employeeId: string;
  previousSessionId: string;
  release(): Promise<void>;
}

export type EmployeeResetGateResult =
  | {
      ok: true;
      lease: InboxRotationLease;
      previousSessionId: string;
      activeSessionId: string;
    }
  | {
      ok: false;
      code:
        | 'INBOX_IN_FLIGHT'
        | 'EMPLOYEE_NOT_FOUND'
        | 'EMPLOYEE_DELETED'
        | 'RESET_IN_PROGRESS'
        | 'RESET_LOCK_TIMEOUT';
      error: string;
      pendingRequests?: PendingInboxRequest[];
    };

export type RegisterInboxResult =
  | { ok: true; record: InboxRequestRecord; duplicate?: boolean }
  | {
      ok: false;
      code:
        | 'SESSION_ARCHIVED'
        | 'SESSION_DELETED'
        | 'SESSION_OWNERSHIP_AMBIGUOUS'
        | 'TARGET_PERMISSION_DENIED'
        | 'SOURCE_SESSION_ARCHIVED'
        | 'SOURCE_SESSION_DELETED'
        | 'EMPLOYEE_RESET_IN_PROGRESS'
        | 'RESET_LOCK_TIMEOUT'
        | 'MESSAGE_ID_CONFLICT';
      error: string;
      ownership?: SessionOwnership;
      suggestedCommand?: string;
    };

const TERMINAL_STATES: ReadonlySet<InboxRequestState> = new Set([
  'replied',
  'needs_check',
  'accepted_no_reply',
  'late_dropped',
  'session_gone',
  'failed',
  'rejected',
  'expired',
]);
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const TURN_META_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LOCK_TIMEOUT_MS = 2000;
const DEFAULT_LEASE_MS = 15000;
const SAFE_FILE_RE = /^[A-Za-z0-9._-]{1,160}$/;

interface RawEmployee {
  id: string;
  teamAgentId: string;
  name: string;
  activeSessionId: string;
  archivedSessionIds: string[];
}

interface RawStore {
  employees: RawEmployee[];
  deletedEmployeeIds: string[];
  deletedSessionIds: string[];
}

interface LockOwnerFile {
  token: string;
  pid: number;
  employeeId: string;
  kind: 'reset' | 'request';
  createdAtMs: number;
  expiresAtMs: number;
}

function hasExplicitRoot(options?: InboxGuardOptions): boolean {
  if (options?.homeDir?.trim()) return true;
  const envExplicit = Boolean(
    process.env.AGENTEAM_DATA_DIR?.trim()
    || process.env.AGENTEAM_CONFIG_DIR?.trim()
    || process.env.AGENTEAM_HOME?.trim(),
  );
  if (envExplicit) return true;
  if (process.env.VITEST) return false;
  return true;
}

function resolveGuardRoot(options?: InboxGuardOptions): string | null {
  if (!hasExplicitRoot(options)) return null;
  const explicit = options?.homeDir?.trim();
  if (explicit) return resolve(explicit);
  return resolveAgenteamDataDir();
}

function nowMs(options?: InboxGuardOptions): number {
  return typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
    ? options.nowMs
    : Date.now();
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(asString).filter(Boolean);
}

function readRawStore(root: string): RawStore {
  const file = join(root, 'employees.json');
  if (!existsSync(file)) {
    return { employees: [], deletedEmployeeIds: [], deletedSessionIds: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
    const entries = Array.isArray(parsed)
      ? parsed
      : Array.isArray(obj.employees) ? obj.employees : [];
    const employees: RawEmployee[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const rec = entry as Record<string, unknown>;
      const id = asString(rec.id);
      if (!id) continue;
      employees.push({
        id,
        teamAgentId: asString(rec.teamAgentId),
        name: asString(rec.name) || id,
        activeSessionId: asString(rec.activeSessionId),
        archivedSessionIds: asStringList(rec.archivedSessionIds),
      });
    }
    return {
      employees,
      deletedEmployeeIds: asStringList(obj.deletedEmployeeIds),
      deletedSessionIds: asStringList(obj.deletedSessionIds),
    };
  } catch {
    return { employees: [], deletedEmployeeIds: [], deletedSessionIds: [] };
  }
}

function toOwner(employee: RawEmployee): SessionArchivedOwner {
  return {
    employeeId: employee.id,
    employeeName: employee.name,
    teamAgentId: employee.teamAgentId,
    activeSessionId: employee.activeSessionId,
  };
}

function ownerSnapshot(owner: SessionArchivedOwner | undefined) {
  if (!owner) return null;
  return {
    employeeId: owner.employeeId,
    teamAgentId: owner.teamAgentId,
    activeSessionId: owner.activeSessionId,
  };
}

function sameOwnerSnapshot(
  a: InboxRequestRecord['targetOwner'],
  b: InboxRequestRecord['targetOwner'],
): boolean {
  if (!a || !b) return a === b;
  return a.employeeId === b.employeeId
    && a.teamAgentId === b.teamAgentId
    && a.activeSessionId === b.activeSessionId;
}

function currentSeatSnapshot(
  store: RawStore,
  sessionId: string,
): { ambiguous: boolean; owner: InboxRequestRecord['targetOwner'] } {
  const live = store.employees.filter((emp) => !store.deletedEmployeeIds.includes(emp.id));
  const active = live.filter((emp) => emp.activeSessionId === sessionId);
  if (active.length > 1) return { ambiguous: true, owner: null };
  return { ambiguous: false, owner: active[0] ? ownerSnapshot(toOwner(active[0])) : null };
}

// Same messageId is only a replay when the request identity and the seats it
// was admitted for are unchanged. Seat changes are checked before any reset/
// archive/permission precheck so a rotated or archived seat cannot hide behind
// a fresh admission failure or fall through to a second dispatch.
function evaluateExistingInboxRequest(
  root: string,
  existing: InboxRequestRecord,
  input: RequestPayload & {
    fromSessionId: string | null;
    toSessionId: string;
    sourceKind: 'internal-session' | 'external-cli';
    replyBack: boolean;
    caller?: InboxCallerIdentity;
  },
): RegisterInboxResult {
  const conflict = (detail: string): RegisterInboxResult => ({
    ok: false,
    code: 'MESSAGE_ID_CONFLICT',
    error: `messageId '${existing.messageId}' was already used by a different request (${detail}).`,
  });
  if (existing.promptHash !== input.promptHash || existing.resultMode !== input.resultMode) {
    return conflict('prompt or resultMode changed');
  }
  if (existing.fromSessionId !== input.fromSessionId
    || existing.toSessionId !== input.toSessionId
    || existing.sourceKind !== input.sourceKind
    || existing.replyBack !== input.replyBack) {
    return conflict('source, target or reply option changed');
  }
  const store = readRawStore(root);
  const target = currentSeatSnapshot(store, input.toSessionId);
  if (target.ambiguous || !sameOwnerSnapshot(existing.targetOwner, target.owner)) {
    return conflict('target seat owner changed');
  }
  const caller = input.fromSessionId
    ? currentSeatSnapshot(store, input.fromSessionId)
    : { ambiguous: false, owner: null };
  if (caller.ambiguous || !sameOwnerSnapshot(existing.callerOwner, caller.owner)) {
    return conflict('caller seat owner changed');
  }
  // A duplicate must still satisfy the same real source/target and explicit
  // expectedOwner constraints as a fresh admission. Only tightening is allowed:
  // a mismatched expectedOwner (including one supplied for a standalone target
  // with no admitted owner) must never reuse the original success receipt.
  const ownership = resolveSessionOwnership(input.toSessionId, {
    homeDir: root,
    caller: input.caller,
  });
  if (ownership.deleted) {
    return {
      ok: false,
      code: 'SESSION_DELETED',
      error: `Target session '${input.toSessionId}' has been deleted and cannot receive messages.`,
      ownership,
    };
  }
  if (input.sourceKind === 'internal-session' && input.fromSessionId) {
    const sourceFailure = checkSourceSessionForRequest(root, input.fromSessionId);
    if (sourceFailure) return { ok: false, ...sourceFailure };
  }
  if (ownership.activeOwners.length > 1) {
    return {
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      error: `Target session '${input.toSessionId}' has multiple active owners.`,
      ownership,
    };
  }
  if (ownership.metadataConflict) {
    return {
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      error: `Session metadata for '${input.toSessionId}' explicitly conflicts with the active employee ownership.`,
      ownership,
    };
  }
  if (ownership.activeOwners.length === 1 && !ownership.authorized) {
    return {
      ok: false,
      code: 'TARGET_PERMISSION_DENIED',
      error: `Caller is not authorized to deliver to active session '${input.toSessionId}'.`,
      ownership,
    };
  }
  if (ownership.activeOwners.length === 0 && ownership.archivedOwners.length > 0) {
    const owner = ownership.archivedOwners[0]!;
    const suggestedCommand = `agenteam employee send ${owner.employeeId} --prompt-file <path>`;
    return {
      ok: false,
      code: 'SESSION_ARCHIVED',
      error: `Target session '${input.toSessionId}' is archived. Use \`${suggestedCommand}\` to deliver to ${owner.employeeName}'s active session instead.`,
      ownership,
      suggestedCommand,
    };
  }
  if (ownership.activeOwners.length === 0 && input.caller?.expectedOwnerEmployeeId !== undefined) {
    return {
      ok: false,
      code: 'TARGET_PERMISSION_DENIED',
      error: `Target session '${input.toSessionId}' has no active owner matching expectedOwnerEmployeeId.`,
      ownership,
    };
  }
  return { ok: true, record: existing, duplicate: true };
}

function findEmployeeForSession(store: RawStore, sessionId: string): RawEmployee | undefined {
  return store.employees.find(emp => emp.activeSessionId === sessionId && !store.deletedEmployeeIds.includes(emp.id))
    ?? store.employees.find((emp) => emp.activeSessionId === sessionId)
    ?? store.employees.find((emp) => emp.archivedSessionIds.includes(sessionId));
}

function explicitSessionIdFieldConflicts(
  row: Record<string, unknown>,
  key: 'employeeId' | 'agentId',
  expected: string,
): boolean {
  if (!Object.prototype.hasOwnProperty.call(row, key)) return false;
  const value = row[key];
  if (typeof value !== 'string') return true;
  const trimmed = value.trim();
  if (!trimmed) return true;
  return !expected || trimmed !== expected;
}

function hasSessionMetadataConflict(
  root: string,
  sessionId: string,
  activeOwner: SessionArchivedOwner,
): boolean {
  const file = join(root, 'sessions.json');
  if (!existsSync(file)) return false;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).sessions)
        ? ((parsed as Record<string, unknown>).sessions as unknown[])
        : [];
    // Normal persisted metadata often has agentDir + employeeId and no agentId.
    // Absent fields are neutral; any present employeeId/agentId must be a
    // non-empty string matching the unique active owner. Inspect every matching
    // row so a conflicting duplicate cannot hide behind a valid first row.
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (asString(rec.id) !== sessionId && asString(rec.sessionId) !== sessionId) continue;
      if (explicitSessionIdFieldConflicts(rec, 'employeeId', activeOwner.employeeId)) return true;
      if (explicitSessionIdFieldConflicts(rec, 'agentId', activeOwner.teamAgentId)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Filtering out deleted employees must not promote their sessions to
// standalone desktop sessions. A live active owner takes precedence.
function hasOnlyDeletedOwners(store: RawStore, sid: string): boolean {
  return store.deletedEmployeeIds.length > 0
    && store.employees.some(emp => store.deletedEmployeeIds.includes(emp.id)
      && (emp.activeSessionId === sid || emp.archivedSessionIds.includes(sid)))
    && !store.employees.some(emp => emp.activeSessionId === sid && !store.deletedEmployeeIds.includes(emp.id));
}

function checkSourceSessionForRequest(
  root: string,
  fromSessionId: string,
): { code: 'SOURCE_SESSION_DELETED' | 'SOURCE_SESSION_ARCHIVED' | 'SESSION_OWNERSHIP_AMBIGUOUS'; error: string } | null {
  const store = readRawStore(root);
  if (store.deletedSessionIds.includes(fromSessionId) || hasOnlyDeletedOwners(store, fromSessionId)) {
    return {
      code: 'SOURCE_SESSION_DELETED',
      error: `Source session '${fromSessionId}' has been deleted.`,
    };
  }
  const live = store.employees.filter((emp) => !store.deletedEmployeeIds.includes(emp.id));
  const sourceActive = live.filter((emp) => emp.activeSessionId === fromSessionId);
  if (sourceActive.length > 1) {
    return {
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      error: `Source session '${fromSessionId}' has multiple active owners.`,
    };
  }
  if (sourceActive.length === 1
    && hasSessionMetadataConflict(root, fromSessionId, toOwner(sourceActive[0]!))) {
    return {
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      error: `Source session metadata for '${fromSessionId}' explicitly conflicts with the active employee ownership.`,
    };
  }
  if (sourceActive.length === 0) {
    const sourceArchived = live.filter((emp) => emp.archivedSessionIds.includes(fromSessionId));
    if (sourceArchived.length > 0) {
      return {
        code: 'SOURCE_SESSION_ARCHIVED',
        error: `Source session '${fromSessionId}' is archived and cannot start new requests.`,
      };
    }
  }
  return null;
}

function hasTargetPermission(
  store: RawStore,
  activeOwner: SessionArchivedOwner,
  caller: InboxCallerIdentity | undefined,
): boolean {
  if (!caller) return true;
  // expectedOwnerEmployeeId is validation only: a mismatch denies, and a match
  // never substitutes for the caller's own authority below.
  if (caller.expectedOwnerEmployeeId !== undefined) {
    const expected = typeof caller.expectedOwnerEmployeeId === 'string'
      ? caller.expectedOwnerEmployeeId.trim()
      : '';
    if (!expected || expected !== activeOwner.employeeId) return false;
  }
  if (caller.kind === 'external-cli') return true;
  if (caller.kind !== 'internal-session') return false;
  const callerSid = asString(caller.sessionId);
  if (!callerSid) return false;
  const callerEmp = findEmployeeForSession(store, callerSid);
  // Non-employee (desktop/user or standalone) sessions carry user authority.
  if (!callerEmp) return true;
  return !store.deletedEmployeeIds.includes(callerEmp.id);
}

export function resolveSessionOwnership(
  sessionId: string,
  options?: InboxGuardOptions & { caller?: InboxCallerIdentity },
): SessionOwnership {
  const sid = asString(sessionId);
  const root = resolveGuardRoot(options);
  if (!root || !sid) {
    return {
      sessionId: sid,
      status: 'unknown',
      activeOwners: [],
      archivedOwners: [],
      deleted: false,
      authorized: true,
    };
  }
  const store = readRawStore(root);
  const deleted = store.deletedSessionIds.includes(sid)
    || hasOnlyDeletedOwners(store, sid);
  const live = store.employees.filter((emp) => !store.deletedEmployeeIds.includes(emp.id));
  const activeOwners = live
    .filter((emp) => emp.activeSessionId === sid)
    .map(toOwner);
  const archivedOwners = live
    .filter((emp) => emp.archivedSessionIds.includes(sid) && emp.activeSessionId !== sid)
    .map(toOwner);
  const activeOwner = activeOwners.length === 1 ? activeOwners[0] : undefined;
  const metadataConflict = Boolean(
    !deleted && activeOwner && hasSessionMetadataConflict(root, sid, activeOwner),
  );
  const authorized = !deleted && Boolean(activeOwner) && !metadataConflict
    && hasTargetPermission(store, activeOwner!, options?.caller);
  let status: SessionOwnership['status'] = 'unknown';
  if (!deleted && activeOwner && authorized) status = 'active';
  else if (!deleted && activeOwners.length === 0 && archivedOwners.length > 0) status = 'archived';
  return {
    sessionId: sid,
    status,
    ...(activeOwner ? { activeOwner } : {}),
    activeOwners,
    archivedOwners,
    deleted,
    authorized,
    ...(metadataConflict ? { metadataConflict: true } : {}),
  };
}

// ---------------------------------------------------------------------------
// Durable request registry
// ---------------------------------------------------------------------------

function requestFileName(messageId: string): string {
  if (SAFE_FILE_RE.test(messageId) && messageId !== '.' && messageId !== '..') {
    return `${messageId}.json`;
  }
  const digest = createHash('sha256').update(messageId).digest('hex').slice(0, 24);
  return `msg-${digest}.json`;
}

function requestsDir(root: string): string {
  return join(root, 'inbox-requests');
}

function requestFilePath(root: string, messageId: string): string {
  return join(requestsDir(root), requestFileName(messageId));
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
    try {
      renameSync(tmp, filePath);
    } catch {
      writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
      try { unlinkSync(tmp); } catch { /* noop */ }
    }
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* noop */ }
    throw err;
  }
}

function normalizeRecord(raw: unknown): InboxRequestRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const messageId = asString(r.messageId);
  const state = asString(r.state) as InboxRequestState;
  if (!messageId || !state) return null;
  if (!TERMINAL_STATES.has(state) && state !== 'pending_dispatch' && state !== 'awaiting_reply') return null;
  const snap = (v: unknown) => {
    if (!v || typeof v !== 'object') return null;
    const s = v as Record<string, unknown>;
    const employeeId = asString(s.employeeId);
    const teamAgentId = asString(s.teamAgentId);
    const activeSessionId = asString(s.activeSessionId);
    return employeeId && activeSessionId ? { employeeId, teamAgentId, activeSessionId } : null;
  };
  return {
    version: 1,
    messageId,
    fromSessionId: asString(r.fromSessionId) || null,
    toSessionId: asString(r.toSessionId),
    sourceKind: r.sourceKind === 'external-cli' ? 'external-cli' : 'internal-session',
    replyBack: r.replyBack === true,
    ...(typeof r.promptHash === 'string' ? { promptHash: r.promptHash } : {}),
    ...(isInboxResultMode(r.resultMode) ? { resultMode: r.resultMode } : {}),
    ...(r.admission === 'accepted' || r.admission === 'failed' || r.admission === 'admission_unconfirmed'
      ? { admission: r.admission } : {}),
    state,
    createdAtMs: typeof r.createdAtMs === 'number' ? r.createdAtMs : 0,
    updatedAtMs: typeof r.updatedAtMs === 'number' ? r.updatedAtMs : 0,
    ...(typeof r.dispatchedAtMs === 'number' ? { dispatchedAtMs: r.dispatchedAtMs } : {}),
    ...(typeof r.settledAtMs === 'number' ? { settledAtMs: r.settledAtMs } : {}),
    ...(typeof r.reason === 'string' ? { reason: r.reason } : {}),
    targetOwner: snap(r.targetOwner),
    callerOwner: snap(r.callerOwner),
    events: Array.isArray(r.events)
      ? r.events.filter((e): e is { state: string; atMs: number; reason?: string } =>
          Boolean(e && typeof e === 'object' && typeof (e as { state?: unknown }).state === 'string'))
      : [],
  };
}

export function readInboxRequestRecord(
  messageId: string,
  options?: InboxGuardOptions,
): InboxRequestRecord | null {
  const root = resolveGuardRoot(options);
  const mid = asString(messageId);
  if (!root || !mid) return null;
  const file = requestFilePath(root, mid);
  if (!existsSync(file)) return null;
  try {
    return normalizeRecord(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return null;
  }
}

export function listInboxRequestRecords(options?: InboxGuardOptions): InboxRequestRecord[] {
  const root = resolveGuardRoot(options);
  if (!root) return [];
  const dir = requestsDir(root);
  if (!existsSync(dir)) return [];
  const records: InboxRequestRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const rec = normalizeRecord(JSON.parse(readFileSync(join(dir, name), 'utf8')));
      if (rec) records.push(rec);
    } catch { /* ignore corrupt */ }
  }
  return records;
}

function writeRecord(root: string, record: InboxRequestRecord): void {
  writeJsonAtomic(requestFilePath(root, record.messageId), record);
}

// First registration for a messageId must be exclusive across processes even
// when two legal targets have no shared employee lock (cross-target or
// standalone). Publish the fully written temp file with a no-overwrite hard
// link; EEXIST means another process already won and must keep its record.
// Any other publication failure must fail closed without writing the final
// path directly, so an uncertain or missing-source link cannot leave a
// partial record behind. Later state updates keep using atomic replacement.
function writeInitialRecord(root: string, record: InboxRequestRecord): boolean {
  const filePath = requestFilePath(root, record.messageId);
  mkdirSync(requestsDir(root), { recursive: true });
  const data = JSON.stringify(record, null, 2);
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, data, 'utf8');
    initialRecordPublishTestHook?.({
      messageId: record.messageId,
      filePath,
      tmpPath: tmp,
    });
    try {
      linkSync(tmp, filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw err;
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* noop */ }
  }
}

function appendEvent(record: InboxRequestRecord, state: string, atMs: number, reason?: string): void {
  record.events.push({ state, atMs, ...(reason ? { reason } : {}) });
  if (record.events.length > 64) record.events.splice(0, record.events.length - 64);
}

export function pruneExpiredInboxRequests(
  options?: InboxGuardOptions,
): { expired: number; pruned: number } {
  const root = resolveGuardRoot(options);
  if (!root) return { expired: 0, pruned: 0 };
  const now = nowMs(options);
  const pendingTtl = options?.pendingTtlMs ?? PENDING_TTL_MS;
  const retention = options?.historyRetentionMs ?? HISTORY_RETENTION_MS;
  const dir = requestsDir(root);
  if (!existsSync(dir)) return { expired: 0, pruned: 0 };
  let expired = 0;
  let pruned = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const file = join(dir, name);
    let record: InboxRequestRecord | null = null;
    try {
      record = normalizeRecord(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      continue;
    }
    if (!record) continue;
    if (!TERMINAL_STATES.has(record.state)) {
      if (now - record.createdAtMs > pendingTtl) {
        record.state = 'expired';
        record.settledAtMs = now;
        record.updatedAtMs = now;
        record.reason = 'pending_ttl_expired';
        appendEvent(record, 'expired', now, 'pending_ttl_expired');
        writeRecord(root, record);
        expired += 1;
      }
      continue;
    }
    const settledAt = record.settledAtMs ?? record.updatedAtMs ?? record.createdAtMs;
    if (now - settledAt > retention) {
      try { unlinkSync(file); pruned += 1; } catch { /* noop */ }
    }
  }
  return { expired, pruned };
}

// ---------------------------------------------------------------------------
// Cross-process employee lock / reset lease
// ---------------------------------------------------------------------------

interface LockHandle {
  token: string;
  lockDir: string;
  heartbeat?: NodeJS.Timeout;
}

function lockDirFor(root: string, employeeId: string): string {
  const safe = /^[A-Za-z0-9._-]{1,128}$/.test(employeeId)
    ? employeeId
    : createHash('sha256').update(employeeId).digest('hex').slice(0, 24);
  return join(root, 'inbox-locks', `employee-${safe}.lock`);
}

function readLockOwner(lockDir: string): LockOwnerFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')) as Partial<LockOwnerFile>;
    if (typeof raw.token !== 'string' || !raw.token
      || typeof raw.expiresAtMs !== 'number'
      || (raw.kind !== 'reset' && raw.kind !== 'request')) {
      return null;
    }
    return {
      token: raw.token,
      pid: typeof raw.pid === 'number' ? raw.pid : 0,
      employeeId: typeof raw.employeeId === 'string' ? raw.employeeId : '',
      kind: raw.kind,
      createdAtMs: typeof raw.createdAtMs === 'number' ? raw.createdAtMs : 0,
      expiresAtMs: raw.expiresAtMs,
    };
  } catch {
    return null;
  }
}

function writeLockOwner(lockDir: string, owner: LockOwnerFile): void {
  const tmp = join(lockDir, `owner.${process.pid}.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(owner), 'utf8');
  try {
    renameSync(tmp, join(lockDir, 'owner.json'));
  } catch {
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify(owner), 'utf8');
    try { unlinkSync(tmp); } catch { /* noop */ }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

type LockAcquireResult =
  | { ok: true; handle: LockHandle }
  | { ok: false; reason: 'reset-live' | 'timeout' };

function writeFreshOwner(
  lockDir: string,
  token: string,
  employeeId: string,
  kind: 'reset' | 'request',
  options?: InboxGuardOptions,
): void {
  const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS;
  const owner: LockOwnerFile = {
    token,
    pid: process.pid,
    employeeId,
    kind,
    createdAtMs: nowMs(options),
    expiresAtMs: nowMs(options) + leaseMs,
  };
  writeLockOwner(lockDir, owner);
}

function reclaimStaleLock(lockDir: string): boolean {
  // Expired/corrupt lock: atomically move it aside, then remove the stale dir.
  // A concurrent reclaimer either wins the rename or gets ENOENT.
  const stale = `${lockDir}.stale-${process.pid}-${randomUUID()}`;
  try {
    renameSync(lockDir, stale);
  } catch {
    // Lost the reclaim race; the next attempt re-reads the lock directory.
    return false;
  }
  try { rmSync(stale, { recursive: true, force: true }); } catch { /* noop */ }
  return true;
}

function acquireLockSync(
  root: string,
  employeeId: string,
  kind: 'reset' | 'request',
  options?: InboxGuardOptions,
): LockAcquireResult {
  const lockDir = lockDirFor(root, employeeId);
  mkdirSync(join(root, 'inbox-locks'), { recursive: true });
  const token = randomUUID();
  // Synchronous callers (request registration) must not block the sidecar
  // event loop. Only immediate acquisition and stale-lock reclaim happen here;
  // live contention is surfaced to the caller as a retryable failure.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      mkdirSync(lockDir);
      writeFreshOwner(lockDir, token, employeeId, kind, options);
      return { ok: true, handle: { token, lockDir } };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw err;
    }
    const owner = readLockOwner(lockDir);
    if (!owner) {
      // Lock directory exists but owner.json is not yet visible. Recheck a few
      // times inline; reset acquisition polls asynchronously below.
      let ageMs = 0;
      try { ageMs = Date.now() - statSync(lockDir).mtimeMs; } catch { /* gone */ }
      if (ageMs < 500) {
        if (attempt < 3) continue;
        return { ok: false, reason: 'timeout' };
      }
      reclaimStaleLock(lockDir);
      continue;
    }
    const live = owner.expiresAtMs > nowMs(options);
    if (live) {
      if (kind === 'request' && owner.kind === 'reset') {
        return { ok: false, reason: 'reset-live' };
      }
      return { ok: false, reason: owner.kind === 'reset' ? 'reset-live' : 'timeout' };
    }
    reclaimStaleLock(lockDir);
  }
  return { ok: false, reason: 'timeout' };
}

async function acquireLockAsync(
  root: string,
  employeeId: string,
  kind: 'reset' | 'request',
  options?: InboxGuardOptions,
): Promise<LockAcquireResult> {
  const lockDir = lockDirFor(root, employeeId);
  mkdirSync(join(root, 'inbox-locks'), { recursive: true });
  const timeout = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const started = Date.now();
  const token = randomUUID();
  for (;;) {
    try {
      mkdirSync(lockDir);
      writeFreshOwner(lockDir, token, employeeId, kind, options);
      return { ok: true, handle: { token, lockDir } };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'ENOTEMPTY') throw err;
    }
    const owner = readLockOwner(lockDir);
    const live = owner !== null && owner.expiresAtMs > nowMs(options);
    if (!owner) {
      // Lock directory exists but owner.json is not yet visible. Allow a short
      // initialization grace window before treating it as a crashed lock.
      let ageMs = 0;
      try { ageMs = Date.now() - statSync(lockDir).mtimeMs; } catch { /* gone */ }
      if (ageMs < 500 && Date.now() - started < timeout) {
        await delay(20);
        continue;
      }
    }
    if (live) {
      if (kind === 'request' && owner.kind === 'reset') {
        return { ok: false, reason: 'reset-live' };
      }
      if (Date.now() - started >= timeout) {
        return { ok: false, reason: owner.kind === 'reset' ? 'reset-live' : 'timeout' };
      }
      await delay(20);
      continue;
    }
    const reclaimed = reclaimStaleLock(lockDir);
    if (Date.now() - started > timeout + 50) {
      return { ok: false, reason: owner?.kind === 'reset' ? 'reset-live' : 'timeout' };
    }
    if (!reclaimed) await delay(20);
  }
}

function releaseLock(handle: LockHandle): void {
  if (handle.heartbeat) {
    clearInterval(handle.heartbeat);
    handle.heartbeat = undefined;
  }
  const owner = readLockOwner(handle.lockDir);
  // Never clear a lock owned by someone else or a newer holder.
  if (!owner || owner.token !== handle.token) return;
  try {
    rmSync(handle.lockDir, { recursive: true, force: true });
  } catch { /* noop */ }
}

function startHeartbeat(
  handle: LockHandle,
  employeeId: string,
  options?: InboxGuardOptions,
): void {
  const leaseMs = options?.leaseMs ?? DEFAULT_LEASE_MS;
  const intervalMs = Math.max(1, options?.heartbeatMs ?? Math.max(1000, Math.floor(leaseMs / 3)));
  const timer = setInterval(() => {
    const current = readLockOwner(handle.lockDir);
    if (!current || current.token !== handle.token) {
      clearInterval(timer);
      return;
    }
    const currentNow = nowMs(options);
    if (current.expiresAtMs <= currentNow) {
      // A suspended process must not revive a lease that already expired and
      // may have been reclaimed by another process.
      clearInterval(timer);
      return;
    }
    try {
      writeLockOwner(handle.lockDir, {
        ...current,
        expiresAtMs: currentNow + leaseMs,
      });
    } catch { /* next tick retries */ }
  }, intervalMs);
  timer.unref?.();
  handle.heartbeat = timer;
}

// ---------------------------------------------------------------------------
// Public guard API
// ---------------------------------------------------------------------------

function disabledRecord(input: {
  messageId: string;
  fromSessionId: string | null;
  toSessionId: string;
  sourceKind: 'internal-session' | 'external-cli';
  replyBack: boolean;
  caller?: InboxCallerIdentity;
}, options?: InboxGuardOptions): InboxRequestRecord {
  const now = nowMs(options);
  return {
    version: 1,
    messageId: input.messageId,
    fromSessionId: input.fromSessionId,
    toSessionId: input.toSessionId,
    sourceKind: input.sourceKind,
    replyBack: input.replyBack,
    state: 'pending_dispatch',
    createdAtMs: now,
    updatedAtMs: now,
    targetOwner: null,
    callerOwner: null,
    events: [{ state: 'pending_dispatch', atMs: now }],
  };
}

export function registerInboxRequest(input: {
  prompt?: string;
  resultMode?: InboxResultMode;
  messageId: string;
  fromSessionId: string | null;
  toSessionId: string;
  sourceKind: 'internal-session' | 'external-cli';
  replyBack: boolean;
  caller?: InboxCallerIdentity;
}, options?: InboxGuardOptions): RegisterInboxResult {
  const root = resolveGuardRoot(options);
  if (!root) return { ok: true, record: disabledRecord(input, options) };
  const messageId = asString(input.messageId);
  const toSessionId = asString(input.toSessionId);
  const fromSessionId = asString(input.fromSessionId) || null;
  const caller: InboxCallerIdentity = input.caller ?? {
    kind: input.sourceKind,
    ...(input.sourceKind === 'internal-session' && fromSessionId ? { sessionId: fromSessionId } : {}),
  };
  const payload: RequestPayload = {
    promptHash: input.prompt === undefined ? undefined : createHash('sha256').update(input.prompt).digest('hex'),
    resultMode: input.resultMode,
  };
  const earlyExisting = readInboxRequestRecord(messageId, options);
  if (earlyExisting) {
    return evaluateExistingInboxRequest(root, earlyExisting, {
      fromSessionId,
      toSessionId,
      sourceKind: input.sourceKind,
      ...payload,
      replyBack: input.replyBack,
      caller,
    });
  }
  registrationPreLockTestHook?.(messageId);
  const before = resolveSessionOwnership(toSessionId, { ...options, caller });
  if (before.deleted) {
    return { ok: false, code: 'SESSION_DELETED', error: `Target session '${toSessionId}' has been deleted and cannot receive messages.`, ownership: before };
  }
  if (input.sourceKind === 'internal-session' && fromSessionId) {
    const sourceFailure = checkSourceSessionForRequest(root, fromSessionId);
    if (sourceFailure) return { ok: false, ...sourceFailure };
  }
  if (before.activeOwners.length > 1) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Target session '${toSessionId}' has multiple active owners.`, ownership: before };
  }
  if (before.metadataConflict) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Session metadata for '${toSessionId}' explicitly conflicts with the active employee ownership.`, ownership: before };
  }
  if (before.activeOwners.length === 1 && !before.authorized) {
    return { ok: false, code: 'TARGET_PERMISSION_DENIED', error: `Caller is not authorized to deliver to active session '${toSessionId}'.`, ownership: before };
  }
  if (before.activeOwners.length === 0 && before.archivedOwners.length > 0) {
    const owner = before.archivedOwners[0]!;
    const suggestedCommand = `agenteam employee send ${owner.employeeId} --prompt-file <path>`;
    return {
      ok: false,
      code: 'SESSION_ARCHIVED',
      error: `Target session '${toSessionId}' is archived. Use \`${suggestedCommand}\` to deliver to ${owner.employeeName}'s active session instead.`,
      ownership: before,
      suggestedCommand,
    };
  }
  if (before.activeOwners.length === 0 && caller.expectedOwnerEmployeeId !== undefined) {
    return {
      ok: false,
      code: 'TARGET_PERMISSION_DENIED',
      error: `Target session '${toSessionId}' has no active owner matching expectedOwnerEmployeeId.`,
      ownership: before,
    };
  }

  const lockEmployeeId = before.activeOwners.length === 1 ? before.activeOwner!.employeeId : '';
  let lock: LockHandle | null = null;
  if (lockEmployeeId) {
    const acquired = acquireLockSync(root, lockEmployeeId, 'request', options);
    if (!acquired.ok) {
      return acquired.reason === 'reset-live'
        ? { ok: false, code: 'EMPLOYEE_RESET_IN_PROGRESS', error: 'Employee session rotation is in progress; retry after it completes.', ownership: before }
        : { ok: false, code: 'RESET_LOCK_TIMEOUT', error: 'Timed out waiting for employee inbox lock.', ownership: before };
    }
    lock = acquired.handle;
  }
  try {
    // Re-read ownership and registry under the cross-process lock. A reset that
    // completed while we waited must not let this request merge into a new round.
    if (lock) registrationAfterLockAcquiredTestHook?.(messageId);
    const existing = readInboxRequestRecord(messageId, options);
    if (existing) {
      return evaluateExistingInboxRequest(root, existing, {
        fromSessionId,
        toSessionId,
        sourceKind: input.sourceKind,
        ...payload,
        replyBack: input.replyBack,
        caller,
      });
    }
    registrationReadMissingTestHook?.(messageId);
    if (input.sourceKind === 'internal-session' && fromSessionId) {
      const sourceFailure = checkSourceSessionForRequest(root, fromSessionId);
      if (sourceFailure) return { ok: false, ...sourceFailure };
    }
    const after = resolveSessionOwnership(toSessionId, { ...options, caller });
    if (after.deleted) {
      return { ok: false, code: 'SESSION_DELETED', error: `Target session '${toSessionId}' has been deleted.`, ownership: after };
    }
    if (after.activeOwners.length > 1) {
      return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Target session '${toSessionId}' has multiple active owners.`, ownership: after };
    }
    if (after.activeOwners.length === 0 && after.archivedOwners.length > 0) {
      const owner = after.archivedOwners[0]!;
      const suggestedCommand = `agenteam employee send ${owner.employeeId} --prompt-file <path>`;
      return {
        ok: false,
        code: 'SESSION_ARCHIVED',
        error: `Target session '${toSessionId}' is archived. Use \`${suggestedCommand}\` instead.`,
        ownership: after,
        suggestedCommand,
      };
    }
    if (after.activeOwners.length === 0 && before.activeOwner) {
      // The employee rotated while we waited: old session is now archived and
      // must not be merged into the new round.
      return { ok: false, code: 'SESSION_ARCHIVED', error: `Target session '${toSessionId}' is no longer active.`, ownership: after };
    }
    if (after.activeOwners.length === 0 && caller.expectedOwnerEmployeeId !== undefined) {
      return {
        ok: false,
        code: 'TARGET_PERMISSION_DENIED',
        error: `Target session '${toSessionId}' has no active owner matching expectedOwnerEmployeeId.`,
        ownership: after,
      };
    }
    if (after.metadataConflict) {
      return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Session metadata for '${toSessionId}' explicitly conflicts with the active employee ownership.`, ownership: after };
    }
    if (after.activeOwners.length === 1 && !after.authorized) {
      return { ok: false, code: 'TARGET_PERMISSION_DENIED', error: `Caller is not authorized to deliver to active session '${toSessionId}'.`, ownership: after };
    }
    if (before.activeOwner && after.activeOwner && before.activeOwner.employeeId !== after.activeOwner.employeeId) {
      return { ok: false, code: 'TARGET_PERMISSION_DENIED', error: `Target session '${toSessionId}' changed owner during registration.`, ownership: after };
    }
    const store = readRawStore(root);
    const targetOwner = ownerSnapshot(after.activeOwner);
    const callerEmp = fromSessionId ? findEmployeeForSession(store, fromSessionId) : undefined;
    const callerOwner = callerEmp && callerEmp.activeSessionId === fromSessionId
      ? ownerSnapshot(toOwner(callerEmp))
      : null;
    const now = nowMs(options);
    const record: InboxRequestRecord = {
      version: 1,
      messageId,
      fromSessionId,
      toSessionId,
      sourceKind: input.sourceKind,
      ...payload,
      replyBack: input.replyBack,
      state: 'pending_dispatch',
      createdAtMs: now,
      updatedAtMs: now,
      targetOwner,
      callerOwner,
      events: [{ state: 'pending_dispatch', atMs: now }],
    };
    if (!writeInitialRecord(root, record)) {
      const winner = readInboxRequestRecord(messageId, options);
      if (!winner) {
        return {
          ok: false,
          code: 'MESSAGE_ID_CONFLICT',
          error: `messageId '${messageId}' already has an unreadable registry record; refusing to overwrite it.`,
        };
      }
      return evaluateExistingInboxRequest(root, winner, {
        fromSessionId,
        toSessionId,
        sourceKind: input.sourceKind,
        ...payload,
        replyBack: input.replyBack,
        caller,
      });
    }
    return { ok: true, record };
  } finally {
    if (lock) releaseLock(lock);
  }
}

export function markInboxRequestDispatched(
  messageId: string,
  outcome: 'accepted' | 'rejected' | 'session_not_found' | 'unconfirmed' | 'failed',
  options?: InboxGuardOptions & { reason?: string },
): InboxRequestRecord | null {
  const root = resolveGuardRoot(options);
  if (!root) return null;
  const record = readInboxRequestRecord(messageId, options);
  if (!record) return null;
  if (TERMINAL_STATES.has(record.state)) return record;
  const now = nowMs(options);
  record.admission = outcome === 'accepted' ? 'accepted'
    : outcome === 'unconfirmed' ? 'admission_unconfirmed' : 'failed';
  record.dispatchedAtMs = now;
  record.updatedAtMs = now;
  const setTerminal = (state: InboxRequestState, reason?: string) => {
    record.state = state;
    record.settledAtMs = now;
    if (reason) record.reason = reason;
    appendEvent(record, state, now, reason);
  };
  switch (outcome) {
    case 'accepted':
      if (record.replyBack) {
        record.state = 'awaiting_reply';
        appendEvent(record, 'awaiting_reply', now, options?.reason);
      } else {
        setTerminal('accepted_no_reply', options?.reason);
      }
      break;
    case 'unconfirmed':
      if (record.replyBack) {
        // Accepted may have reached target; keep blocking until reply/expiry.
        record.state = 'awaiting_reply';
        appendEvent(record, 'awaiting_reply', now, options?.reason ?? 'unconfirmed');
      } else {
        // Unconfirmed non-waiting stays pending_dispatch until timeout/clear failure.
        appendEvent(record, 'pending_dispatch', now, options?.reason ?? 'unconfirmed');
      }
      break;
    case 'session_not_found':
      setTerminal('session_gone', options?.reason);
      break;
    case 'rejected':
      setTerminal('rejected', options?.reason);
      break;
    case 'failed':
      setTerminal('failed', options?.reason);
      break;
  }
  writeRecord(root, record);
  return record;
}

export function markInboxRequestSettled(
  messageId: string,
  terminal: 'replied' | 'needs_check' | 'late_dropped' | 'session_gone' | 'failed' | 'accepted_no_reply' | 'rejected' | 'expired',
  options?: InboxGuardOptions & { reason?: string },
): InboxRequestRecord | null {
  const root = resolveGuardRoot(options);
  if (!root) return null;
  const record = readInboxRequestRecord(messageId, options);
  if (!record) return null;
  const now = nowMs(options);
  if (TERMINAL_STATES.has(record.state)) {
    // Idempotent: never regress or overwrite a terminal state; record the
    // duplicate attempt for traceability only.
    appendEvent(record, `duplicate_settlement:${terminal}`, now, options?.reason);
    record.updatedAtMs = now;
    writeRecord(root, record);
    return record;
  }
  if (
    terminal === 'replied'
    || terminal === 'needs_check'
    || terminal === 'late_dropped'
    || terminal === 'accepted_no_reply'
  ) {
    record.admission = 'accepted';
  } else if (!record.dispatchedAtMs && terminal !== 'expired') {
    record.admission = 'failed';
  }
  record.state = terminal;
  record.settledAtMs = now;
  record.updatedAtMs = now;
  if (options?.reason) record.reason = options.reason;
  appendEvent(record, terminal, now, options?.reason);
  writeRecord(root, record);
  return record;
}

function collectPendingRequests(
  root: string,
  employeeId: string,
  previousSessionId: string,
  options?: InboxGuardOptions,
): PendingInboxRequest[] {
  pruneExpiredInboxRequests(options);
  const pending: PendingInboxRequest[] = [];
  const seen = new Set<string>();
  const add = (item: PendingInboxRequest) => {
    const key = `${item.direction}:${item.messageId}`;
    if (seen.has(key)) return;
    seen.add(key);
    pending.push(item);
  };
  const records = listInboxRequestRecords(options);
  const recordIds = new Set<string>();
  for (const record of records) {
    recordIds.add(record.messageId);
    if (TERMINAL_STATES.has(record.state)) continue;
    const inbound = record.toSessionId === previousSessionId
      || (record.targetOwner?.employeeId === employeeId && record.targetOwner.activeSessionId === previousSessionId);
    const outbound = record.fromSessionId === previousSessionId
      || (record.callerOwner?.employeeId === employeeId && record.callerOwner.activeSessionId === previousSessionId);
    if (!inbound && !outbound) continue;
    add({
      messageId: record.messageId,
      fromSessionId: record.fromSessionId,
      toSessionId: record.toSessionId,
      direction: inbound ? 'inbound' : 'outbound',
      expectsReply: record.replyBack,
      state: record.state === 'pending_dispatch' ? 'pending_dispatch' : 'awaiting_reply',
      createdAtMs: record.createdAtMs,
      source: 'registry',
    });
  }
  // Legacy / cross-restart evidence: persisted turn-meta entries for this
  // session (inbound) or from this session (outbound).
  const turnDir = join(root, 'inbox-turn-meta');
  if (existsSync(turnDir)) {
    const now = nowMs(options);
    for (const name of readdirSync(turnDir)) {
      if (!name.endsWith('.json')) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(readFileSync(join(turnDir, name), 'utf8')) as Record<string, unknown>;
      } catch { continue; }
      const fileSessionId = asString(parsed.sessionId) || name.replace(/\.json$/, '');
      const metas = Array.isArray(parsed.metas) ? parsed.metas : [];
      for (const rawMeta of metas) {
        if (!rawMeta || typeof rawMeta !== 'object') continue;
        const meta = rawMeta as Record<string, unknown>;
        if (meta.replyBack !== true) continue;
        const originalMessageId = asString(meta.originalMessageId);
        if (!originalMessageId || recordIds.has(originalMessageId)) continue;
        const createdAtMs = typeof meta.createdAtMs === 'number' ? meta.createdAtMs : 0;
        if (now - createdAtMs > TURN_META_TTL_MS) continue;
        const fromSessionId = asString(meta.fromSessionId) || null;
        if (fileSessionId === previousSessionId) {
          add({
            messageId: originalMessageId,
            fromSessionId,
            toSessionId: previousSessionId,
            direction: 'inbound',
            expectsReply: true,
            state: 'awaiting_reply',
            createdAtMs,
            source: 'turn-meta',
          });
        } else if (fromSessionId === previousSessionId) {
          add({
            messageId: originalMessageId,
            fromSessionId: previousSessionId,
            toSessionId: fileSessionId,
            direction: 'outbound',
            expectsReply: true,
            state: 'awaiting_reply',
            createdAtMs,
            source: 'turn-meta',
          });
        }
      }
    }
  }
  return pending;
}

export async function acquireEmployeeResetLease(
  employeeId: string,
  options?: InboxGuardOptions,
): Promise<EmployeeResetGateResult> {
  const id = asString(employeeId);
  const root = resolveGuardRoot(options);
  if (!root) {
    return {
      ok: true,
      lease: { employeeId: id, previousSessionId: '', async release() { /* noop */ } },
      previousSessionId: '',
      activeSessionId: '',
    };
  }
  const acquired = await acquireLockAsync(root, id, 'reset', options);
  if (!acquired.ok) {
    return acquired.reason === 'reset-live'
      ? { ok: false, code: 'RESET_IN_PROGRESS', error: `Another reset is already in progress for employee '${id}'.` }
      : { ok: false, code: 'RESET_LOCK_TIMEOUT', error: `Timed out waiting for employee '${id}' lock.` };
  }
  const handle = acquired.handle;
  let released = false;
  const lease: InboxRotationLease = {
    employeeId: id,
    previousSessionId: '',
    async release() {
      if (released) return;
      released = true;
      releaseLock(handle);
    },
  };
  try {
    // Re-read durable ownership under the lock.
    const store = readRawStore(root);
    if (store.deletedEmployeeIds.includes(id)) {
      releaseLock(handle);
      return { ok: false, code: 'EMPLOYEE_DELETED', error: `Employee '${id}' has been deleted.` };
    }
    const employee = store.employees.find((emp) => emp.id === id);
    if (!employee) {
      releaseLock(handle);
      return { ok: false, code: 'EMPLOYEE_NOT_FOUND', error: `Employee '${id}' not found.` };
    }
    const previousSessionId = employee.activeSessionId;
    const pendingRequests = collectPendingRequests(root, id, previousSessionId, options);
    if (pendingRequests.length > 0) {
      releaseLock(handle);
      return {
        ok: false,
        code: 'INBOX_IN_FLIGHT',
        error: `Employee '${id}' has ${pendingRequests.length} pending inbox request(s); settle or wait before rotating sessions.`,
        pendingRequests,
      };
    }
    startHeartbeat(handle, id, options);
    lease.previousSessionId = previousSessionId;
    return {
      ok: true,
      lease,
      previousSessionId,
      activeSessionId: previousSessionId,
    };
  } catch (err) {
    releaseLock(handle);
    throw err;
  }
}

export function checkReplyDelivery(input: {
  requestMessageId: string;
  fromSessionId: string;
  toSessionId: string;
}, options?: InboxGuardOptions): {
  ok: boolean;
  code?: 'SESSION_ARCHIVED' | 'SOURCE_SESSION_ARCHIVED' | 'SESSION_OWNERSHIP_CHANGED' | 'SESSION_OWNERSHIP_AMBIGUOUS';
  error?: string;
} {
  const root = resolveGuardRoot(options);
  if (!root) return { ok: true };
  const fromSid = asString(input.fromSessionId);
  const toSid = asString(input.toSessionId);
  const requestId = asString(input.requestMessageId);
  const store = readRawStore(root);
  const live = store.employees.filter((emp) => !store.deletedEmployeeIds.includes(emp.id));
  const ownersOf = (sid: string) => ({
    active: live.filter((emp) => emp.activeSessionId === sid).map(toOwner),
    archived: live.filter((emp) => emp.archivedSessionIds.includes(sid) && emp.activeSessionId !== sid).map(toOwner),
  });
  const target = ownersOf(toSid);
  const source = ownersOf(fromSid);
  const deleted = (sid: string) => store.deletedSessionIds.includes(sid) || hasOnlyDeletedOwners(store, sid);

  if (deleted(toSid) || (target.active.length === 0 && target.archived.length > 0)) {
    return { ok: false, code: 'SESSION_ARCHIVED', error: `Reply target session '${toSid}' is archived or deleted.` };
  }
  if (target.active.length > 1) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Reply target session '${toSid}' has multiple active owners.` };
  }
  if (deleted(fromSid) || (source.active.length === 0 && source.archived.length > 0)) {
    return { ok: false, code: 'SOURCE_SESSION_ARCHIVED', error: `Reply source session '${fromSid}' is archived or deleted.` };
  }
  if (source.active.length > 1) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Reply source session '${fromSid}' has multiple active owners.` };
  }
  if (target.active.length === 1
    && hasSessionMetadataConflict(root, toSid, target.active[0]!)) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Reply target session metadata for '${toSid}' explicitly conflicts with the active employee ownership.` };
  }
  if (source.active.length === 1
    && hasSessionMetadataConflict(root, fromSid, source.active[0]!)) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Reply source session metadata for '${fromSid}' explicitly conflicts with the active employee ownership.` };
  }

  const record = requestId ? readInboxRequestRecord(requestId, options) : null;
  if (record) {
    if (record.targetOwner) {
      const srcOwner = source.active[0];
      if (!srcOwner
        || srcOwner.employeeId !== record.targetOwner.employeeId
        || srcOwner.teamAgentId !== record.targetOwner.teamAgentId
        || fromSid !== record.targetOwner.activeSessionId) {
        return { ok: false, code: 'SESSION_OWNERSHIP_CHANGED', error: `Late reply source '${fromSid}' no longer matches the request's recorded target owner.` };
      }
    } else if (source.active.length === 1 && source.archived.length > 0) {
      return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Legacy reply source '${fromSid}' has ambiguous ownership.` };
    }
    if (record.callerOwner) {
      const dstOwner = target.active[0];
      if (!dstOwner
        || dstOwner.employeeId !== record.callerOwner.employeeId
        || dstOwner.teamAgentId !== record.callerOwner.teamAgentId
        || toSid !== record.callerOwner.activeSessionId) {
        return { ok: false, code: 'SESSION_OWNERSHIP_CHANGED', error: `Late reply target '${toSid}' no longer matches the request's recorded caller owner.` };
      }
    } else if (target.active.length === 1 && target.archived.length > 0) {
      return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: `Legacy reply target '${toSid}' has ambiguous ownership.` };
    }
    return { ok: true };
  }

  // No registry record (legacy turn-meta): require unambiguous current ownership.
  if ((target.active.length === 1 && target.archived.length > 0)
    || (source.active.length === 1 && source.archived.length > 0)) {
    return { ok: false, code: 'SESSION_OWNERSHIP_AMBIGUOUS', error: 'Reply ownership is ambiguous without a request snapshot.' };
  }
  return { ok: true };
}
