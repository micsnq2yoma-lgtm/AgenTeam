import { isGroupPeer } from '../../shared/imGroupPeer';
import {
  isEmployeeTier,
  normalizeCoordinatorGuardrails,
  type CoordinatorGuardrails,
  type EmployeeTier,
} from '../../shared/types/employee';
import { workspacePathsEqual } from '../../shared/workspacePath';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { resolveAgenteamDataDir } from '../utils/data-root';
import { FileBusyError, withFileLock, withFileLockSync } from '../utils/file-lock';
import { dirname, join, resolve } from 'node:path';

import {
  executionTargetFromLegacyMetadata,
  type ExecutionTarget,
} from '../../shared/executionTarget';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
import {
  allocateUniqueEmployeeName,
  deduplicateTeamEmployeeNames,
  EMPLOYEE_NAME_DUPLICATE_CODE,
  findDuplicateEmployeeInTeam,
  formatDuplicateEmployeeNameError,
  normalizeEmployeeNameKey,
} from '../../shared/employeeName';
import { isDeepStrictEqual } from 'node:util';
import { uniqueActiveEmployee } from '../../shared/activeEmployee';
import { collectContinuedSessionIds, normalizeContinuationOf } from '../../shared/sessionContinuation';

export class DuplicateEmployeeNameError extends Error {
  readonly code = EMPLOYEE_NAME_DUPLICATE_CODE;

  constructor(name: string) {
    super(formatDuplicateEmployeeNameError(name));
    this.name = 'DuplicateEmployeeNameError';
  }
}

/**
 * Schema aligned with ISS-005 Phase 1A (`~/.agenteam/employees.json`).
 *
 * Each Employee is a durable role under a Team (AgentConfig / workspace) that
 * owns an active session and an archived session history, with optional
 * heterogeneous execution target & permission overrides.
 */
export interface EmployeeRecord {
  id: string;
  teamAgentId: string;
  name: string;
  roleTitle?: string;
  tier?: EmployeeTier;
  defaultTarget?: ExecutionTarget;
  coordinatorGuardrails?: CoordinatorGuardrails;
  permissionMode?: string;
  workdirId?: string;
  activeSessionId: string;
  archivedSessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EmployeesStoreFile {
  /** Rust `employee_store.rs` canonical schema version field. */
  version: 1;
  employees: EmployeeRecord[];
  deletedEmployeeIds?: string[];
  deletedSessionIds?: string[];
}

export interface EmployeesStoreState {
  version: number;
  employees: EmployeeRecord[];
  deletedEmployeeIds: string[];
  deletedSessionIds: string[];
}

export interface EmployeeStoreOptions {
  /** Override `~/.agenteam` root directory (used in tests or custom installations). */
  homeDir?: string;
  /** Strictly read-only snapshot mode: never performs best-effort write-back heals on read. */
  readOnly?: boolean;
  /** Optional cross-process lock acquisition timeout override in milliseconds. */
  lockTimeoutMs?: number;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeEmployeeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

/**
 * Resolve the AgenTeam home directory (`~/.agenteam` by default).
 * Respects explicit option override first, then unified data-root resolution.
 */
export function resolveAgenTeamHomeDir(homeDirOverride?: string): string {
  const explicit = homeDirOverride?.trim();
  if (explicit) return resolve(explicit);
  return resolveAgenteamDataDir();
}

export function resolveEmployeesFilePath(options?: EmployeeStoreOptions): string {
  return join(resolveAgenTeamHomeDir(options?.homeDir), 'employees.json');
}

export function resolveGlobalUserProfilePath(options?: EmployeeStoreOptions): string {
  return join(resolveAgenTeamHomeDir(options?.homeDir), 'profile', 'USER.md');
}

export function resolveEmployeeIdentityPath(workspacePath: string, employeeId: string): string | null {
  if (!workspacePath || !isSafeEmployeeIdentifier(employeeId)) return null;
  return join(workspacePath, 'employees', employeeId, 'IDENTITY.md');
}

export function resolveSessionPersonaPath(
  sessionId: string,
  options?: EmployeeStoreOptions,
): string | null {
  if (!isSafeEmployeeIdentifier(sessionId)) return null;
  return join(resolveAgenTeamHomeDir(options?.homeDir), 'sessions-v2', `${sessionId}.persona.md`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const KNOWN_EMPLOYEE_RECORD_KEYS = new Set([
  'id',
  'teamAgentId',
  'name',
  'roleTitle',
  'tier',
  'defaultTarget',
  'coordinatorGuardrails',
  'permissionMode',
  'workdirId',
  'activeSessionId',
  'archivedSessionIds',
  'createdAt',
  'updatedAt',
]);

function employeeExtraFieldKeys(employee: EmployeeRecord): string[] {
  return Object.entries(employee)
    .filter(([key, value]) => !KNOWN_EMPLOYEE_RECORD_KEYS.has(key) && value !== undefined)
    .map(([key]) => key);
}

function normalizeEmployeeRecord(raw: unknown): EmployeeRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (
    !isSafeEmployeeIdentifier(obj.id)
    || !isNonEmptyString(obj.name)
    || !isNonEmptyString(obj.activeSessionId)
  ) {
    return null;
  }
  // Missing/empty teamAgentId is a legacy incomplete record, not a malformed one:
  // preserve it so recovery never drops employees before ownership can be decided.
  const teamAgentId = typeof obj.teamAgentId === 'string' ? obj.teamAgentId.trim() : '';
  const nowIso = new Date().toISOString();
  const archivedSessionIds = Array.isArray(obj.archivedSessionIds)
    ? obj.archivedSessionIds.filter((item): item is string => isNonEmptyString(item))
    : [];
  const coordinatorGuardrails = normalizeCoordinatorGuardrails(obj.coordinatorGuardrails);
  const defaultTarget =
    obj.defaultTarget && typeof obj.defaultTarget === 'object'
      ? (obj.defaultTarget as ExecutionTarget)
      : undefined;
  // Preserve unknown extension fields (parity with Rust `EmployeeRecord.extra`).
  const extra: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!KNOWN_EMPLOYEE_RECORD_KEYS.has(key) && value !== undefined) {
      extra[key] = value;
    }
  }
  return {
    ...extra,
    id: obj.id,
    teamAgentId,
    name: obj.name.trim(),
    ...(isNonEmptyString(obj.roleTitle) ? { roleTitle: obj.roleTitle.trim() } : {}),
    ...(isEmployeeTier(obj.tier) ? { tier: obj.tier } : {}),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(coordinatorGuardrails ? { coordinatorGuardrails } : {}),
    ...(isNonEmptyString(obj.permissionMode) ? { permissionMode: obj.permissionMode.trim() } : {}),
    ...(isNonEmptyString(obj.workdirId) ? { workdirId: obj.workdirId.trim() } : {}),
    activeSessionId: obj.activeSessionId.trim(),
    archivedSessionIds,
    createdAt: isNonEmptyString(obj.createdAt) ? obj.createdAt : nowIso,
    updatedAt: isNonEmptyString(obj.updatedAt) ? obj.updatedAt : nowIso,
  } as EmployeeRecord;
}

function normalizeIdList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (!isNonEmptyString(item)) continue;
    const trimmed = item.trim();
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function pushUniqueId(list: string[], id: string): void {
  const trimmed = id.trim();
  if (!trimmed) return;
  if (!list.includes(trimmed)) {
    list.push(trimmed);
  }
}

export class EmployeesStoreReadError extends Error {
  readonly filePath: string;
  readonly causeError: unknown;

  constructor(filePath: string, causeError: unknown) {
    const detail = causeError instanceof Error ? causeError.message : String(causeError);
    super(`Failed to read employees store at ${filePath}: ${detail}`);
    this.name = 'EmployeesStoreReadError';
    this.filePath = filePath;
    this.causeError = causeError;
  }
}

export class EmployeeStoreWriteError extends Error {
  readonly filePath: string;
  readonly causeError: unknown;

  constructor(filePath: string, causeError: unknown) {
    const detail = causeError instanceof Error ? causeError.message : String(causeError);
    super(`Failed to write employees store at ${filePath}: ${detail}`);
    this.name = 'EmployeeStoreWriteError';
    this.filePath = filePath;
    this.causeError = causeError;
  }
}

export class EmployeeStoreConflictError extends Error {
  readonly code = 'employee_conflict';
  readonly filePath: string;
  readonly causeError?: unknown;

  constructor(filePath: string, message: string, causeError?: unknown) {
    super(message);
    this.name = 'EmployeeStoreConflictError';
    this.filePath = filePath;
    this.causeError = causeError;
  }
}

function emptyEmployeesStoreState(): EmployeesStoreState {
  return {
    version: 1,
    employees: [],
    deletedEmployeeIds: [],
    deletedSessionIds: [],
  };
}

function spinWaitMs(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    // brief synchronous backoff for transient cross-process file contention
  }
}

function stripLeadingBom(raw: string): string {
  return raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw;
}

function readStoreRawSnapshotUnlocked(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  return stripLeadingBom(readFileSync(filePath, 'utf8'));
}

function readEmployeesStoreStrictWithSnapshotUnlocked(
  options?: EmployeeStoreOptions,
): { state: EmployeesStoreState; initialRaw: string | null } {
  const filePath = resolveEmployeesFilePath(options);
  if (!existsSync(filePath)) {
    return { state: emptyEmployeesStoreState(), initialRaw: null };
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('employees store path is not a regular file');
      }
      const raw = stripLeadingBom(readFileSync(filePath, 'utf8'));
      const parsed = JSON.parse(raw) as unknown;
      const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
      if (!Array.isArray(parsed) && !obj) {
        throw new Error('employees store root must be an object or array');
      }
      const entries = Array.isArray(parsed)
        ? parsed
        : obj && Array.isArray(obj.employees)
          ? obj.employees
          : [];
      const employees: EmployeeRecord[] = [];
      for (const item of entries) {
        const normalized = normalizeEmployeeRecord(item);
        if (normalized) employees.push(normalized);
      }
      const version = typeof obj?.version === 'number' && Number.isFinite(obj.version)
        ? obj.version
        : 1;
      return {
        state: {
          version,
          employees,
          deletedEmployeeIds: normalizeIdList(obj?.deletedEmployeeIds),
          deletedSessionIds: normalizeIdList(obj?.deletedSessionIds),
        },
        initialRaw: raw,
      };
    } catch (err) {
      lastError = err;
      if (attempt < 2) {
        spinWaitMs(25 * (attempt + 1));
      }
    }
  }
  throw new EmployeesStoreReadError(filePath, lastError);
}

/**
 * Strict reader for `employees.json` that also returns the raw UTF-8 snapshot
 * (without leading BOM) read from disk, enabling read-modify-write callers to
 * pass a cross-window snapshot CAS guard (`expectedStoreRaw`) into the store lock.
 */
export function readEmployeesStoreStrictWithSnapshot(
  options?: EmployeeStoreOptions,
): { state: EmployeesStoreState; initialRaw: string | null } {
  return readEmployeesStoreStrictWithSnapshotUnlocked(options);
}

/**
 * Strict reader for `employees.json`: retries transient read/parse failures with
 * short backoff and throws `EmployeesStoreReadError` if an existing store file
 * still cannot be read or parsed, preventing read-modify-write callers from
 * wiping the roster with an empty store.
 */
export function readEmployeesStoreStrict(options?: EmployeeStoreOptions): EmployeesStoreState {
  return readEmployeesStoreStrictWithSnapshotUnlocked(options).state;
}

export function readEmployeesStore(options?: EmployeeStoreOptions): EmployeesStoreState {
  try {
    return readEmployeesStoreStrict(options);
  } catch (err) {
    console.error('[employee-store] readEmployeesStore failed after retries:', err);
    return emptyEmployeesStoreState();
  }
}

function runtimeFromExecutor(executor: unknown): string | undefined {
  switch (executor) {
    case 'claude-sdk':
      return 'builtin';
    case 'agy-acp':
      return 'antigravity';
    case 'claude-code':
      return 'claude-code';
    case 'system-codex':
    case 'managed-codex':
      return 'codex';
    default:
      return undefined;
  }
}

function normalizeDefaultTargetForStore(raw: unknown): ExecutionTarget | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const runtime = isNonEmptyString(obj.runtime)
    ? obj.runtime.trim()
    : runtimeFromExecutor(obj.executor);
  const model = isNonEmptyString(obj.model)
    ? obj.model.trim()
    : (isNonEmptyString(obj.modelId) ? obj.modelId.trim() : undefined);
  return {
    ...obj,
    ...(runtime ? { runtime } : {}),
    ...(model ? { model } : {}),
  } as unknown as ExecutionTarget;
}

function renameWithWindowsRetry(src: string, dest: string): void {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      renameSync(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
        lastErr = err;
        // Brief synchronous backoff for transient Windows file lock contention
        const until = Date.now() + 15 * (attempt + 1);
        while (Date.now() < until) {
          // spin briefly
        }
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

const EMPLOYEES_STORE_LOCK_TIMEOUT_MS = 5000;
const EMPLOYEES_STORE_LOCK_STALE_MS = 30000;
const EMPLOYEES_STORE_LOCK_POLL_MS = 25;
const activeSyncLockPaths = new Set<string>();

function employeesStoreLockPath(options?: EmployeeStoreOptions): string {
  return resolve(`${resolveEmployeesFilePath(options)}.lock`);
}

function ensureEmployeesStoreDir(options?: EmployeeStoreOptions): void {
  mkdirSync(dirname(resolveEmployeesFilePath(options)), { recursive: true });
}

function withEmployeesStoreLockSync<T>(
  options: EmployeeStoreOptions | undefined,
  op: (filePath: string) => T,
): T {
  const filePath = resolveEmployeesFilePath(options);
  const lockPath = employeesStoreLockPath(options);
  if (activeSyncLockPaths.has(lockPath)) {
    return op(filePath);
  }
  ensureEmployeesStoreDir(options);
  try {
    return withFileLockSync(
      {
        lockPath,
        timeoutMs: options?.lockTimeoutMs ?? EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
        staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
        pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
      },
      () => {
        activeSyncLockPaths.add(lockPath);
        try {
          return op(filePath);
        } finally {
          activeSyncLockPaths.delete(lockPath);
        }
      },
    );
  } catch (err) {
    if (err instanceof FileBusyError) {
      throw new EmployeeStoreConflictError(
        filePath,
        `Employee store is locked by another writer (${lockPath}); retry.`,
        err,
      );
    }
    throw err;
  }
}
function writeEmployeesStoreUnlocked(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
  expectedInitialRaw?: string | null,
): void {
  const filePath = resolveEmployeesFilePath(options);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const deletedEmployeeIds = normalizeIdList(store.deletedEmployeeIds);
  const deletedSessionIds = normalizeIdList(store.deletedSessionIds);
  const normalizedEmployees = store.employees.map((emp) => ({
    ...emp,
    coordinatorGuardrails: normalizeCoordinatorGuardrails(emp.coordinatorGuardrails),
    ...(emp.defaultTarget ? { defaultTarget: normalizeDefaultTargetForStore(emp.defaultTarget) } : {}),
  }));
  // Write only canonical `version: 1` (never emit both `version` and `schemaVersion`,
  // which triggers serde duplicate-field errors on older Rust readers).
  const payload: EmployeesStoreFile = {
    version: 1,
    employees: normalizedEmployees,
    ...(deletedEmployeeIds.length > 0 ? { deletedEmployeeIds } : {}),
    ...(deletedSessionIds.length > 0 ? { deletedSessionIds } : {}),
  };
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    if (expectedInitialRaw !== undefined) {
      let currentRaw: string | null | undefined;
      try {
        currentRaw = readStoreRawSnapshotUnlocked(filePath);
      } catch {
        currentRaw = undefined;
      }
      if (currentRaw !== expectedInitialRaw) {
        try {
          if (existsSync(tmpPath)) unlinkSync(tmpPath);
        } catch {
          // Best-effort temp cleanup.
        }
        throw new EmployeeStoreConflictError(
          filePath,
          'employees.json changed concurrently; retry.',
        );
      }
    }
    renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw err;
  }
}

export function writeEmployeesStore(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
): void {
  withEmployeesStoreLockSync(options, (filePath) => {
    const initialRaw = readStoreRawSnapshotUnlocked(filePath);
    writeEmployeesStoreUnlocked(store, options, initialRaw);
  });
}

// Mirror Rust reassigned_desks. This exception only affects roster visibility.
function reassignedDesks(store: EmployeesStoreState, options?: EmployeeStoreOptions): Set<string> {
  const protectedIds = new Set<string>();
  if (!store.deletedEmployeeIds.length || !store.deletedSessionIds.length) return protectedIds;
  const candidates = store.employees.filter((emp) =>
    !store.deletedEmployeeIds.includes(emp.id) && store.deletedSessionIds.includes(emp.activeSessionId));
  if (!candidates.length) return protectedIds;
  const readRows = (name: string): Record<string, unknown>[] => {
    const path = join(resolveAgenTeamHomeDir(options?.homeDir), name);
    const rows: unknown = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
  };
  try {
    const projects = readRows('projects.json');
    const sessions = readRows('sessions.json');
    for (const emp of candidates) {
      const sid = emp.activeSessionId;
      if (!sid || candidates.filter((item) => item.activeSessionId === sid).length !== 1) continue;
      const matches = sessions.filter((item) => item.id === sid);
      if (matches.length !== 1) continue;
      const { employeeId, agentId, agentDir } = matches[0];
      if (typeof employeeId !== 'string' || !employeeId.trim() || employeeId === emp.id
        || !store.deletedEmployeeIds.includes(employeeId) || !emp.teamAgentId?.trim()
        || typeof agentDir !== 'string' || !agentDir.trim()) continue;
      const roots = projects.filter((project) =>
        typeof project.path === 'string' && workspacePathsEqual(project.path, agentDir));
      if (roots.length !== 1) continue;
      const ids = [roots[0].id, roots[0].agentId];
      if (!ids.includes(emp.teamAgentId)) continue;
      if (agentId !== undefined && (typeof agentId !== 'string' || !agentId.trim() || !ids.includes(agentId))) continue;
      protectedIds.add(emp.id);
    }
  } catch {
    // Missing or unreadable evidence cannot override a deletion.
    return new Set();
  }
  return protectedIds;
}

function filterAndDeduplicateEmployeesUnlocked(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
): {
  employees: EmployeeRecord[];
  renamedCount: number;
} {
  let visible = store.employees;
  if (store.deletedEmployeeIds.length > 0 || store.deletedSessionIds.length > 0) {
    const deletedEmpSet = new Set(store.deletedEmployeeIds);
    const deletedSessSet = new Set(store.deletedSessionIds);
    const protectedIds = reassignedDesks(store, options);
    visible = store.employees.filter(
      (emp) => !deletedEmpSet.has(emp.id) && (!deletedSessSet.has(emp.activeSessionId) || protectedIds.has(emp.id)),
    );
  }
  // Do not let an unrelated read persist a name change on disputed records.
  const seen = new Set<string>();
  const disputed = new Set<string>();
  for (const item of visible) {
    if (seen.has(item.activeSessionId)) disputed.add(item.activeSessionId);
    seen.add(item.activeSessionId);
  }
  const { employees: deduplicated, renamed } = deduplicateTeamEmployeeNames(visible);
  if (disputed.size && visible.some((item, index) =>
    disputed.has(item.activeSessionId) && deduplicated[index]?.name !== item.name)) {
    return { employees: visible, renamedCount: 0 };
  }
  return { employees: deduplicated, renamedCount: renamed.length };
}

function readVisibleEmployeesFromStore(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
): EmployeeRecord[] {
  const { employees: deduplicated, renamedCount } = filterAndDeduplicateEmployeesUnlocked(store, options);
  if (renamedCount > 0 && !options?.readOnly) {
    try {
      writeEmployees(deduplicated, options);
    } catch {
      // Best-effort heal; still return deduplicated view.
    }
  }
  return deduplicated;
}

function readEmployeesStrict(options?: EmployeeStoreOptions): EmployeeRecord[] {
  return readVisibleEmployeesFromStore(readEmployeesStoreStrict(options), options);
}

export function readEmployees(options?: EmployeeStoreOptions): EmployeeRecord[] {
  return readVisibleEmployeesFromStore(readEmployeesStore(options), options);
}

function writeEmployeesUnlocked(
  existing: EmployeesStoreState,
  employees: readonly EmployeeRecord[],
  options: EmployeeStoreOptions | undefined,
  initialRaw: string | null,
): void {
  // A roster write must not turn an unresolved session marker into a desk
  // deletion. Explicit removals go through removeEmployee/tombstoneDeletedSession.
  const verified = reassignedDesks(existing, options);
  const retained = existing.employees.filter((emp) =>
    !existing.deletedEmployeeIds.includes(emp.id) && existing.deletedSessionIds.includes(emp.activeSessionId)
    && !verified.has(emp.id) && !employees.some((next) => next.id === emp.id));
  writeEmployeesStoreUnlocked(
    {
      version: existing.version,
      employees: [...employees, ...retained],
      deletedEmployeeIds: existing.deletedEmployeeIds,
      deletedSessionIds: existing.deletedSessionIds,
    },
    options,
    initialRaw,
  );
}

export function writeEmployees(
  employees: readonly EmployeeRecord[],
  options?: EmployeeStoreOptions,
): void {
  withEmployeesStoreLockSync(options, () => {
    const { state: existing, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    writeEmployeesUnlocked(existing, employees, options, initialRaw);
  });
}

export function isEmployeeDeleted(
  employeeId: string,
  options?: EmployeeStoreOptions,
): boolean {
  const id = employeeId.trim();
  if (!id) return false;
  return readEmployeesStore(options).deletedEmployeeIds.includes(id);
}

export function isSessionDeleted(
  sessionId: string,
  options?: EmployeeStoreOptions,
): boolean {
  const sid = sessionId.trim();
  if (!sid) return false;
  return readEmployeesStore(options).deletedSessionIds.includes(sid);
}

export function isActiveOnAnotherDesk(remaining: readonly EmployeeRecord[], sessionId: string): boolean {
  return remaining.some((employee) => employee.activeSessionId.trim() === sessionId.trim());
}

export function removeEmployee(
  employeeId: string,
  options?: EmployeeStoreOptions,
): { removed: EmployeeRecord; sessionIds: string[] } | null {
  const id = employeeId.trim();
  if (!id) return null;
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const idx = store.employees.findIndex((item) => item.id === id);
    if (idx < 0) return null;
    const removed = store.employees[idx]!;
    const candidates: string[] = [];
    pushUniqueId(candidates, removed.activeSessionId);
    for (const sid of removed.archivedSessionIds) {
      pushUniqueId(candidates, sid);
    }
    const nextEmployees = store.employees.filter((item) => item.id !== id);
    const sessionIds = candidates.filter((sid) => !isActiveOnAnotherDesk(nextEmployees, sid));
    const deletedEmployeeIds = [...store.deletedEmployeeIds];
    const deletedSessionIds = [...store.deletedSessionIds];
    pushUniqueId(deletedEmployeeIds, removed.id);
    for (const sid of sessionIds) {
      pushUniqueId(deletedSessionIds, sid);
    }
    writeEmployeesStoreUnlocked(
      {
        version: store.version,
        employees: nextEmployees,
        deletedEmployeeIds,
        deletedSessionIds,
      },
      options,
      initialRaw,
    );
    return { removed, sessionIds };
  });
}

export function tombstoneDeletedSession(
  sessionId: string,
  options?: EmployeeStoreOptions,
): { removedEmployee: EmployeeRecord | null } {
  const sid = sessionId.trim();
  if (!sid) return { removedEmployee: null };
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const deletedEmployeeIds = [...store.deletedEmployeeIds];
    const deletedSessionIds = [...store.deletedSessionIds];
    pushUniqueId(deletedSessionIds, sid);

    let removedEmployee: EmployeeRecord | null = null;
    const nextEmployees: EmployeeRecord[] = [];
    for (const emp of store.employees) {
      if (emp.activeSessionId === sid || emp.id === sid) {
        removedEmployee = emp;
        pushUniqueId(deletedEmployeeIds, emp.id);
        pushUniqueId(deletedSessionIds, emp.activeSessionId);
        for (const archivedSid of emp.archivedSessionIds) {
          pushUniqueId(deletedSessionIds, archivedSid);
        }
      } else if (emp.archivedSessionIds.includes(sid)) {
        nextEmployees.push({
          ...emp,
          archivedSessionIds: emp.archivedSessionIds.filter((item) => item !== sid),
        });
      } else {
        nextEmployees.push(emp);
      }
    }
    writeEmployeesStoreUnlocked(
      {
        version: store.version,
        employees: nextEmployees,
        deletedEmployeeIds,
        deletedSessionIds,
      },
      options,
      initialRaw,
    );
    return { removedEmployee };
  });
}

// Keep the write model intact. A roster projection must never feed a store rewrite.
function groupRosterExclusions(all: EmployeeRecord[], homeDir?: string): Set<string> {
  const root = resolveAgenTeamHomeDir(homeDir);
  const load = (path: string) => {
    try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')); }
    catch { return undefined; }
  };
  const candidates = new Set(all.filter(e => e.id === e.activeSessionId && !e.archivedSessionIds.length
    && !e.roleTitle && !e.defaultTarget && !e.permissionMode && !e.workdirId && !e.coordinatorGuardrails).map(e => e.id));
  if (!candidates.size) return new Set();
  const sessions = load(join(root, 'sessions.json'));
  if (!Array.isArray(sessions)) return new Set();
  const peers = new Set<string>();
  const agents = load(join(root, 'config.json'))?.agents;
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!Array.isArray(agent?.channels) || !isSafeEmployeeIdentifier(agent.id)) continue;
    for (const channel of agent.channels) {
      if (!isSafeEmployeeIdentifier(channel?.id)) continue;
      candidates.delete(channel.boundEmployeeId);
      candidates.delete(channel.defaultSessionId);
      const state = load(join(root, 'agents', agent.id, 'channels', channel.id, 'state.json'));
      for (const rows of [state?.activeSessions, state?.peerSessionHistory]) {
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (row?.sourceType !== 'group') continue;
          if (row.sessionId) peers.add(row.sessionId);
          if (Array.isArray(row.sessionIds)) for (const id of row.sessionIds) peers.add(id);
        }
      }
    }
  }
  return new Set(sessions.filter(row => candidates.has(row?.id)
    && isGroupPeer(row, peers.has(row.id))).map(row => row.id));
}

export function listEmployees(
  filter?: { teamAgentId?: string },
  options?: EmployeeStoreOptions,
): EmployeeRecord[] {
  const records = readEmployees({ ...options, readOnly: options?.readOnly ?? true });
  const excluded = groupRosterExclusions(records, options?.homeDir);
  const all = records.filter(e => !excluded.has(e.id));
  const teamAgentId = filter?.teamAgentId?.trim();
  if (!teamAgentId) return all;
  return all.filter((employee) => employee.teamAgentId === teamAgentId);
}

export function getEmployeeById(
  employeeId: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | undefined {
  const id = employeeId.trim();
  if (!id) return undefined;
  return readEmployees(options).find((employee) => employee.id === id);
}

export function findEmployeeBySessionId(
  sessionId: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | undefined {
  const sid = sessionId.trim();
  if (!sid) return undefined;
  return readEmployees(options).find(
    (employee) =>
      employee.activeSessionId === sid
      || employee.archivedSessionIds.includes(sid),
  );
}

export function findEmployeeByActiveSessionId(
  sessionId: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | undefined {
  const sid = sessionId.trim();
  if (!sid) return undefined;
  return uniqueActiveEmployee(readEmployees({ ...options, readOnly: true }), sid);
}

export function assertUniqueEmployeeNameInTeam(
  teamAgentId: string,
  candidateName: string,
  excludeEmployeeId?: string,
  options?: EmployeeStoreOptions,
): void {
  const employees = readEmployees(options);
  const duplicate = findDuplicateEmployeeInTeam(
    employees,
    teamAgentId,
    candidateName,
    excludeEmployeeId,
  );
  if (duplicate) {
    throw new DuplicateEmployeeNameError(candidateName);
  }
}

function readContinuedSessionIds(options?: EmployeeStoreOptions): Set<string> {
  const sessionsPath = join(resolveAgenTeamHomeDir(options?.homeDir), 'sessions.json');
  if (!existsSync(sessionsPath)) return new Set();
  try {
    const raw = readFileSync(sessionsPath, 'utf8').replace(/^\uFEFF/, '');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    const nodes: { id: string; continuationOf?: ReturnType<typeof normalizeContinuationOf> }[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const record = item as Record<string, unknown>;
      const id = typeof record.id === 'string' ? record.id.trim() : '';
      if (!id) continue;
      nodes.push({ id, continuationOf: normalizeContinuationOf(record.continuationOf) });
    }
    return collectContinuedSessionIds(nodes);
  } catch {
    return new Set();
  }
}

// An explicit owner is not permission to remove another claimant.
function renameRoster(sid: string, options?: EmployeeStoreOptions) {
  const employees = readEmployeesStrict({ ...options, readOnly: true });
  if (employees.filter(item => item.activeSessionId === sid).length > 1) {
    throw Object.assign(new Error('Conflicting active session owners'), { code: 'EMPLOYEE_OWNER_CONFLICT' });
  }
  return employees;
}

export function assertUniqueEmployeeNameForSessionRename(
  sessionId: string,
  candidateName: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | null {
  const sid = sessionId.trim();
  const trimmedName = candidateName.trim();
  if (!sid || !trimmedName) return null;
  const employees = renameRoster(sid, options);
  const current = uniqueActiveEmployee(employees, sid);
  if (!current) return null;
  const continuedSessionIds = readContinuedSessionIds(options);
  const visiblePeers = continuedSessionIds.size > 0
    ? employees.filter((item) => item.id === current.id || !continuedSessionIds.has(item.activeSessionId))
    : employees;
  const duplicate = findDuplicateEmployeeInTeam(
    visiblePeers,
    current.teamAgentId,
    trimmedName,
    current.id,
  );
  if (duplicate) {
    throw new DuplicateEmployeeNameError(trimmedName);
  }
  return current;
}

export function resolveUniqueAutoTitleForSession(
  sessionId: string,
  candidateTitle: string,
  options?: EmployeeStoreOptions,
): string {
  const trimmed = candidateTitle.trim();
  const sid = sessionId.trim();
  if (!sid || !trimmed) return trimmed;
  const employees = readEmployees({ ...options, readOnly: true });
  const current = uniqueActiveEmployee(employees, sid);
  if (!current) return trimmed;
  const usedKeys = new Set<string>();
  for (const emp of employees) {
    if (emp.teamAgentId === current.teamAgentId && emp.id !== current.id) {
      usedKeys.add(normalizeEmployeeNameKey(emp.name));
    }
  }
  return allocateUniqueEmployeeName(trimmed, usedKeys);
}

export function createEmployeeId(): string {
  return `emp-${randomUUID().slice(0, 8)}`;
}

export function upsertEmployee(
  record: EmployeeRecord,
  options?: EmployeeStoreOptions,
): EmployeeRecord {
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const { employees } = filterAndDeduplicateEmployeesUnlocked(store, options);
    // Concurrency fallback (aligned with Rust `create_employee_in_dir`): if Rust
    // migration raced ahead during `employee hire --prompt` and auto-promoted the
    // freshly started session into a bare ghost record (`id === activeSessionId`,
    // same team), upgrade/replace that ghost record in place instead of colliding
    // with ourselves, while still rejecting duplicates against any other real
    // employee in the same team.
    const autoPromotedIdx = employees.findIndex(
      (item) =>
        item.id !== record.id
        && item.teamAgentId === record.teamAgentId
        && item.id === record.activeSessionId
        && item.activeSessionId === record.activeSessionId,
    );
    const peersForDupCheck = autoPromotedIdx >= 0
      ? employees.filter((_, index) => index !== autoPromotedIdx)
      : employees;
    const duplicate = findDuplicateEmployeeInTeam(
      peersForDupCheck,
      record.teamAgentId,
      record.name,
      record.id,
    );
    if (duplicate) {
      throw new DuplicateEmployeeNameError(record.name);
    }
    const idx = employees.findIndex((item) => item.id === record.id);
    let next: EmployeeRecord[];
    if (idx >= 0) {
      next = employees
        .map((item, index) => (index === idx ? record : item))
        .filter((_, index) => index !== autoPromotedIdx);
    } else if (autoPromotedIdx >= 0) {
      next = employees.map((item, index) => (index === autoPromotedIdx ? record : item));
    } else {
      next = [...employees, record];
    }
    writeEmployeesUnlocked(store, next, options, initialRaw);
    return record;
  });
}

export function removeEmployeeById(
  employeeId: string,
  options?: EmployeeStoreOptions,
): boolean {
  const id = employeeId.trim();
  if (!id) return false;
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const { employees } = filterAndDeduplicateEmployeesUnlocked(store, options);
    const next = employees.filter((item) => item.id !== id);
    if (next.length === employees.length) return false;
    writeEmployeesUnlocked(store, next, options, initialRaw);
    return true;
  });
}

/**
 * Narrow, tombstone-free cleanup for an auto-promoted bare ghost record
 * (`id === sessionId && activeSessionId === sessionId`) under `teamAgentId`
 * when a concurrent `employee hire --prompt` fails before committing its real
 * `emp-*` record. Never touches real `emp-*` records or tombstones.
 */
export function removeAutoPromotedPlaceholderForSession(
  teamAgentId: string,
  sessionId: string,
  options?: EmployeeStoreOptions,
): boolean {
  const tid = teamAgentId.trim();
  const sid = sessionId.trim();
  if (!tid || !sid) return false;
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const nextEmployees = store.employees.filter(
      (item) => !(item.id === sid && item.activeSessionId === sid && item.teamAgentId === tid),
    );
    if (nextEmployees.length === store.employees.length) {
      return false;
    }
    writeEmployeesStoreUnlocked(
      {
        version: store.version,
        employees: nextEmployees,
        deletedEmployeeIds: store.deletedEmployeeIds,
        deletedSessionIds: store.deletedSessionIds,
      },
      options,
      initialRaw,
    );
    return true;
  });
}

export function renameEmployee(
  employeeId: string,
  nextName: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | null {
  const id = employeeId.trim();
  const trimmedName = nextName.trim();
  if (!id || !trimmedName) return null;

  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const { employees } = filterAndDeduplicateEmployeesUnlocked(store, options);
    const idx = employees.findIndex((item) => item.id === id);
    if (idx < 0) return null;

    const current = employees[idx]!;
    const duplicate = findDuplicateEmployeeInTeam(
      employees,
      current.teamAgentId,
      trimmedName,
      current.id,
    );
    if (duplicate) {
      throw new DuplicateEmployeeNameError(trimmedName);
    }
    if (current.name === trimmedName) return current;

    const updated: EmployeeRecord = {
      ...current,
      name: trimmedName,
      updatedAt: new Date().toISOString(),
    };
    const next = [...employees];
    next[idx] = updated;
    writeEmployeesUnlocked(store, next, options, initialRaw);
    return updated;
  });
}

const DEFAULT_EMPLOYEE_PLACEHOLDER_NAMES = new Set([
  'New Chat',
  'New Tab',
  '新对话',
  '未命名智能体',
]);

export function isPlaceholderEmployeeName(name: string): boolean {
  return DEFAULT_EMPLOYEE_PLACEHOLDER_NAMES.has(name.trim());
}

function hasEmployeeDeskData(employee: EmployeeRecord): boolean {
  return Boolean(
    employee.roleTitle?.trim()
    || employee.defaultTarget
    || employee.permissionMode?.trim()
    || employee.coordinatorGuardrails
    || employee.workdirId?.trim()
    || employee.archivedSessionIds.length > 0,
  );
}

// An auto-promoted shell mirrors its session id as its own employee id and
// carries no desk customization or unknown extension fields. Anything else is a
// user/formal record.
export function isShadowShellEmployee(employee: EmployeeRecord): boolean {
  const id = employee.id.trim();
  const active = employee.activeSessionId.trim();
  return Boolean(id) && id === active
    && isPlaceholderEmployeeName(employee.name)
    && !hasEmployeeDeskData(employee)
    && employeeExtraFieldKeys(employee).length === 0;
}

function isFormalEmployeeRecord(employee: EmployeeRecord): boolean {
  return !isShadowShellEmployee(employee)
    && (employee.id.trim().startsWith('emp-')
      || !isPlaceholderEmployeeName(employee.name)
      || hasEmployeeDeskData(employee)
      || employeeExtraFieldKeys(employee).length > 0);
}

interface ShadowHealContext {
  homeDir: string;
  channelBoundIds: Set<string>;
  channelConfigUncertain: boolean;
  sessionOwners: Map<string, string>;
  workspaceRoots: string[];
}

function collectChannelBindingIds(value: unknown, ids: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectChannelBindingIds(item, ids);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (isNonEmptyString(obj.boundEmployeeId)) {
    ids.add(obj.boundEmployeeId.trim());
  }
  for (const key of ['channels', 'agents', 'imBotConfig', 'imBotConfigs']) {
    if (key in obj) collectChannelBindingIds(obj[key], ids);
  }
}

function readShadowHealContext(options?: EmployeeStoreOptions): ShadowHealContext {
  const homeDir = resolveAgenTeamHomeDir(options?.homeDir);
  const channelBoundIds = new Set<string>();
  let channelConfigUncertain = false;
  const configPath = join(homeDir, 'config.json');
  if (pathBlocksShadowRemoval(configPath)) {
    try {
      collectChannelBindingIds(JSON.parse(readFileSync(configPath, 'utf8')), channelBoundIds);
    } catch {
      channelConfigUncertain = true;
    }
  }
  const sessionOwners = new Map<string, string>();
  try {
    const rows = JSON.parse(readFileSync(join(homeDir, 'sessions.json'), 'utf8')) as unknown;
    if (Array.isArray(rows)) {
      for (const row of rows) {
        if (!row || typeof row !== 'object') continue;
        const session = row as Record<string, unknown>;
        if (isNonEmptyString(session.id) && isNonEmptyString(session.employeeId)) {
          sessionOwners.set(session.id.trim(), session.employeeId.trim());
        }
      }
    }
  } catch {
    // Missing/unreadable session index carries no explicit owner evidence.
  }
  const workspaceRoots = [join(homeDir, 'workspace')];
  try {
    const projects = JSON.parse(readFileSync(join(homeDir, 'projects.json'), 'utf8')) as unknown;
    if (Array.isArray(projects)) {
      for (const project of projects) {
        if (!project || typeof project !== 'object') continue;
        const path = (project as Record<string, unknown>).path;
        if (isNonEmptyString(path) && !workspaceRoots.includes(path.trim())) {
          workspaceRoots.push(path.trim());
        }
      }
    }
  } catch {
    // No projects index: only the default workspace root is checked.
  }
  return { homeDir, channelBoundIds, channelConfigUncertain, sessionOwners, workspaceRoots };
}

// `lstatSync` treats a dangling symlink as present; any error other than ENOENT
// is conservatively treated as "persona may exist".
function pathBlocksShadowRemoval(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function protectsShadowId(context: ShadowHealContext, shadowId: string): boolean {
  if (context.channelConfigUncertain || context.channelBoundIds.has(shadowId)) return true;
  if (!isSafeEmployeeIdentifier(shadowId)) return true;
  for (const root of context.workspaceRoots) {
    if (pathBlocksShadowRemoval(join(root, 'employees', shadowId))) return true;
  }
  return pathBlocksShadowRemoval(
    join(context.homeDir, 'sessions-v2', `${shadowId}.persona.md`),
  );
}

function archivedByOtherEmployee(
  store: EmployeesStoreState,
  sessionId: string,
  exemptIds: Set<string>,
): boolean {
  return store.employees.some(employee =>
    !exemptIds.has(employee.id)
    && !store.deletedEmployeeIds.includes(employee.id)
    && employee.archivedSessionIds.some(id => id === sessionId));
}

// Scoped, idempotent repair for one target employee's current active session
// conflict. The shadow id is tombstoned as an employee only; sessions remain
// untouched, and unrelated conflict pairs are never inspected.
export function healShadowConflictsForEmployeeUnlocked(
  store: EmployeesStoreState,
  employeeId: string,
  options?: EmployeeStoreOptions,
): string[] {
  const id = employeeId.trim();
  if (!id) return [];
  const deletedEmployees = new Set(store.deletedEmployeeIds);
  const deletedSessions = new Set(store.deletedSessionIds);
  const formal = store.employees.find(employee =>
    employee.id === id && !deletedEmployees.has(employee.id));
  if (!formal) return [];
  const active = formal.activeSessionId.trim();
  if (!active || deletedSessions.has(active)) return [];
  const group = store.employees.filter(employee =>
    !deletedEmployees.has(employee.id)
    && !deletedSessions.has(employee.activeSessionId)
    && employee.activeSessionId.trim() === active);
  if (group.length < 2) return [];
  const team = group[0]!.teamAgentId.trim();
  if (!team || !group.every(employee => employee.teamAgentId.trim() === team)) return [];
  if (!isFormalEmployeeRecord(formal)) return [];
  if (group.filter(isFormalEmployeeRecord).length !== 1) return [];
  const shadows = group.filter(isShadowShellEmployee);
  if (shadows.length !== group.length - 1) return [];
  if (shadows.some(shadow => deletedSessions.has(shadow.id))) return [];
  const context = readShadowHealContext(options);
  const explicitOwner = context.sessionOwners.get(active);
  if (explicitOwner && explicitOwner !== formal.id) return [];
  if (shadows.some(shadow => protectsShadowId(context, shadow.id))) return [];
  const shadowIds = new Set(shadows.map(shadow => shadow.id));
  if (archivedByOtherEmployee(store, active, shadowIds)
    || shadows.some(shadow => archivedByOtherEmployee(store, shadow.id, shadowIds))) {
    return [];
  }
  store.employees = store.employees.filter(employee => !shadowIds.has(employee.id));
  const removed = [...shadowIds].sort();
  for (const shadowId of removed) {
    if (!store.deletedEmployeeIds.includes(shadowId)) store.deletedEmployeeIds.push(shadowId);
  }
  return removed;
}

export function healShadowEmployeeConflictsForEmployee(
  employeeId: string,
  options?: EmployeeStoreOptions,
): string[] {
  const id = employeeId.trim();
  if (!id) return [];
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const removed = healShadowConflictsForEmployeeUnlocked(store, id, options);
    if (removed.length === 0) return [];
    writeEmployeesStoreUnlocked(store, options, initialRaw);
    return removed;
  });
}

/**
 * Keep a bound EmployeeRecord's `name` in sync when its active session is
 * renamed (explicitly by the user or via first-turn auto-title).
 *
 * - Never touches archived sessions (`archivedSessionIds`).
 * - When `onlyIfDefaultOrMatches` is set (auto-title path), only updates if the
 *   employee still carries a default placeholder name or the previous session
 *   title, so user-customized employee names are never overwritten.
 */
export function syncEmployeeNameForSession(
  sessionId: string,
  nextName: string,
  options?: EmployeeStoreOptions & {
    onlyIfDefaultOrMatches?: string;
    mode?: 'user' | 'auto';
  },
): EmployeeRecord | null {
  const sid = sessionId.trim();
  const trimmedName = nextName.trim();
  if (!sid || !trimmedName) return null;

  return withEmployeesStoreLockSync(options, () => {
    const auto = options?.mode === 'auto' || options?.onlyIfDefaultOrMatches !== undefined;
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const employees = auto
      ? filterAndDeduplicateEmployeesUnlocked(store, { ...options, readOnly: true }).employees
      : renameRoster(sid, options);
    if (auto && !uniqueActiveEmployee(employees, sid)) return null;
    const idx = employees.findIndex((item) => item.activeSessionId === sid);
    if (idx < 0) return null;

    const current = employees[idx]!;
    const isAutoMode = options?.mode === 'auto' || options?.onlyIfDefaultOrMatches !== undefined;

    if (options?.onlyIfDefaultOrMatches !== undefined) {
      const prevTitle = options.onlyIfDefaultOrMatches.trim();
      const isReplaceable =
        DEFAULT_EMPLOYEE_PLACEHOLDER_NAMES.has(current.name)
        || (prevTitle.length > 0 && current.name === prevTitle);
      if (!isReplaceable) return null;
    }

    const continuedSessionIds = readContinuedSessionIds(options);
    const visiblePeers = continuedSessionIds.size > 0
      ? employees.filter((item) => item.id === current.id || !continuedSessionIds.has(item.activeSessionId))
      : employees;

    let resolvedName = trimmedName;
    if (isAutoMode) {
      const usedKeys = new Set<string>();
      for (const emp of visiblePeers) {
        if (emp.teamAgentId === current.teamAgentId && emp.id !== current.id) {
          usedKeys.add(normalizeEmployeeNameKey(emp.name));
        }
      }
      resolvedName = allocateUniqueEmployeeName(trimmedName, usedKeys);
    } else {
      const duplicate = findDuplicateEmployeeInTeam(
        visiblePeers,
        current.teamAgentId,
        trimmedName,
        current.id,
      );
      if (duplicate) {
        throw new DuplicateEmployeeNameError(trimmedName);
      }
    }

    if (current.name === resolvedName) return current;

    const updated: EmployeeRecord = {
      ...current,
      name: resolvedName,
      updatedAt: new Date().toISOString(),
    };
    const next = [...employees];
    next[idx] = updated;
    writeEmployeesUnlocked(store, next, options, initialRaw);
    return updated;
  });
}

export interface EmployeeConfigSyncPatch {
  runtime?: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
  /**
   * `undefined` = not provided (keep existing employee value),
   * `null` = explicitly clear (the Session resolved no permission mode),
   * string = set to this exact resolved value.
   */
  permissionMode?: string | null;
  /**
   * Optional user-supplied title to sync into the bound employee's `name`
   * within the same locked transaction (avoiding an unlocked second write).
   */
  title?: string;
}

/** Failure receipt for locked employee-store mutations; never swallowed silently. */
export interface EmployeeConfigSyncReceipt {
  ok: boolean;
  /** Number of visible Employees whose activeSessionId matched the source Session. */
  matched: number;
  /** Ids of Employees actually rewritten in this transaction. */
  updatedIds: string[];
  error?: string;
  /** Non-fatal warning when an optional in-transaction name sync collided with a team sibling. */
  nameSyncWarning?: string;
}

function applyEmployeeConfigPatch(
  current: EmployeeRecord,
  patch: EmployeeConfigSyncPatch,
  updatedAt: string,
): EmployeeRecord {
  const nextDefaultTarget = patch.runtime
    ? executionTargetFromLegacyMetadata({
        runtime: patch.runtime,
        runtimeSource: patch.runtimeSource,
        providerId: patch.providerId,
        model: patch.model,
        reasoningEffort: patch.reasoningEffort,
      })
    : current.defaultTarget;
  const updated: EmployeeRecord = {
    ...current,
    ...(nextDefaultTarget ? { defaultTarget: nextDefaultTarget } : {}),
    updatedAt,
  };
  if (!nextDefaultTarget) delete updated.defaultTarget;
  if (patch.permissionMode === null) {
    delete updated.permissionMode;
  } else if (patch.permissionMode !== undefined) {
    const trimmed = patch.permissionMode.trim();
    if (trimmed) updated.permissionMode = trimmed;
    else delete updated.permissionMode;
  }
  return updated;
}

function isVisibleEmployeeInStore(
  store: EmployeesStoreState,
  employee: EmployeeRecord,
  protectedIds?: ReadonlySet<string>,
): boolean {
  if (store.deletedEmployeeIds.includes(employee.id)) return false;
  if (store.deletedSessionIds.includes(employee.activeSessionId) && !protectedIds?.has(employee.id)) {
    return false;
  }
  return true;
}

function applyOptionalTitleInTransaction(
  employees: EmployeeRecord[],
  primaryEmployeeId: string,
  nextTitle: string | undefined,
  updatedAt: string,
  options?: EmployeeStoreOptions,
): string | undefined {
  const trimmedTitle = nextTitle?.trim();
  if (!trimmedTitle) return undefined;
  const idx = employees.findIndex((item) => item.id === primaryEmployeeId);
  if (idx < 0) return undefined;
  const current = employees[idx]!;
  if (current.name === trimmedTitle) return undefined;

  const continuedSessionIds = readContinuedSessionIds(options);
  const visiblePeers = continuedSessionIds.size > 0
    ? employees.filter((item) => item.id === current.id || !continuedSessionIds.has(item.activeSessionId))
    : employees;
  const duplicate = findDuplicateEmployeeInTeam(
    visiblePeers,
    current.teamAgentId,
    trimmedTitle,
    current.id,
  );
  if (duplicate) {
    return formatDuplicateEmployeeNameError(trimmedTitle);
  }
  employees[idx] = {
    ...current,
    name: trimmedTitle,
    updatedAt,
  };
  return undefined;
}

/**
 * Synchronize every visible Employee bound to `sessionId` (all rows with
 * `activeSessionId === sessionId`) under the cross-process employees-store
 * file lock. Read-modify-write happens inside one lock acquisition against
 * the fresh on-disk store so concurrent updates cannot be lost. Never mutates
 * `activeSessionId` or `archivedSessionIds`.
 */
export async function syncEmployeeConfigForSession(
  sessionId: string,
  patch: EmployeeConfigSyncPatch,
  options?: EmployeeStoreOptions,
): Promise<EmployeeConfigSyncReceipt> {
  const sid = sessionId.trim();
  if (!sid) {
    return { ok: false, matched: 0, updatedIds: [], error: 'invalid_session_id' };
  }
  try {
    ensureEmployeesStoreDir(options);
  } catch (error) {
    return {
      ok: false,
      matched: 0,
      updatedIds: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    return await withFileLock(
      {
        lockPath: employeesStoreLockPath(options),
        timeoutMs: options?.lockTimeoutMs ?? EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
        staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
        pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
      },
      async () => {
        const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
        const protectedIds = reassignedDesks(store, options);
        const matched = store.employees.filter(
          (employee) => employee.activeSessionId === sid && isVisibleEmployeeInStore(store, employee, protectedIds),
        );
        if (matched.length === 0) {
          return { ok: true, matched: 0, updatedIds: [] };
        }
        const updatedAt = new Date().toISOString();
        const matchedIds = new Set(matched.map((employee) => employee.id));
        const next = store.employees.map((employee) =>
          matchedIds.has(employee.id) ? applyEmployeeConfigPatch(employee, patch, updatedAt) : employee,
        );
        const nameSyncWarning = applyOptionalTitleInTransaction(
          next,
          matched[0]!.id,
          patch.title,
          updatedAt,
          options,
        );
        writeEmployeesStoreUnlocked(
          {
            version: store.version,
            employees: next,
            deletedEmployeeIds: store.deletedEmployeeIds,
            deletedSessionIds: store.deletedSessionIds,
          },
          options,
          initialRaw,
        );
        return {
          ok: true,
          matched: matched.length,
          updatedIds: [...matchedIds],
          ...(nameSyncWarning ? { nameSyncWarning } : {}),
        };
      },
    );
  } catch (error) {
    return {
      ok: false,
      matched: 0,
      updatedIds: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Desktop continuation contract for bound Employees: atomically move every
 * visible Employee whose `activeSessionId === sourceSessionId` to the new
 * continuation Session (archiving the predecessor id) and write the resolved
 * target config/permission mode (and optional title) in the same locked
 * transaction.
 */
export async function rebindEmployeeForContinuationSession(
  sourceSessionId: string,
  targetSessionId: string,
  patch: EmployeeConfigSyncPatch,
  options?: EmployeeStoreOptions,
): Promise<EmployeeConfigSyncReceipt> {
  const source = sourceSessionId.trim();
  const target = targetSessionId.trim();
  if (!source || !target || source === target) {
    return { ok: false, matched: 0, updatedIds: [], error: 'invalid_rebind_sessions' };
  }
  try {
    ensureEmployeesStoreDir(options);
  } catch (error) {
    return {
      ok: false,
      matched: 0,
      updatedIds: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    return await withFileLock(
      {
        lockPath: employeesStoreLockPath(options),
        timeoutMs: options?.lockTimeoutMs ?? EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
        staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
        pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
      },
      async () => {
        const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
        const protectedIds = reassignedDesks(store, options);
        const matched = store.employees.filter(
          (employee) => employee.activeSessionId === source && isVisibleEmployeeInStore(store, employee, protectedIds),
        );
        if (matched.length === 0) {
          return { ok: true, matched: 0, updatedIds: [] };
        }
        const matchedIds = new Set(matched.map((employee) => employee.id));
        if (store.deletedSessionIds.includes(target)
          || matched.some(employee => employee.archivedSessionIds.includes(target))) {
          throw new Error('target_session_conflict');
        }
        const blockers = store.employees.filter(employee =>
          !matchedIds.has(employee.id) && !store.deletedEmployeeIds.includes(employee.id)
          && (employee.activeSessionId.trim() === target || employee.id.trim() === target
            || employee.archivedSessionIds.includes(target)));
        const targetTeam = matched[0]!.teamAgentId.trim();
        const context = readShadowHealContext(options);
        const evictedIds = new Set(blockers.map(blocker => blocker.id));
        const safeShadows = blockers.length === 1
          && targetTeam.length > 0
          && matched.every(employee => employee.teamAgentId.trim() === targetTeam)
          && context.sessionOwners.get(target) === undefined
          && blockers.every(blocker =>
            isShadowShellEmployee(blocker)
            && blocker.activeSessionId.trim() === target
            && blocker.teamAgentId.trim() === targetTeam
            && !store.deletedSessionIds.includes(blocker.id)
            && !protectsShadowId(context, blocker.id)
            && !archivedByOtherEmployee(store, target, evictedIds)
            && !archivedByOtherEmployee(store, blocker.id, evictedIds));
        if (blockers.length > 0 && !safeShadows) {
          throw new Error('target_session_conflict');
        }
        if (safeShadows) {
          store.employees = store.employees.filter(employee => !evictedIds.has(employee.id));
          for (const id of evictedIds) {
            if (!store.deletedEmployeeIds.includes(id)) store.deletedEmployeeIds.push(id);
          }
        }
        const updatedAt = new Date().toISOString();
        const next = store.employees.map((employee) => {
          if (!matchedIds.has(employee.id)) return employee;
          const archived = employee.archivedSessionIds.includes(source)
            ? [...employee.archivedSessionIds]
            : [...employee.archivedSessionIds, source];
          return applyEmployeeConfigPatch(
            {
              ...employee,
              activeSessionId: target,
              archivedSessionIds: archived,
            },
            patch,
            updatedAt,
          );
        });
        const nameSyncWarning = applyOptionalTitleInTransaction(
          next,
          matched[0]!.id,
          patch.title,
          updatedAt,
          options,
        );
        writeEmployeesStoreUnlocked(
          {
            version: store.version,
            employees: next,
            deletedEmployeeIds: [...store.deletedEmployeeIds],
            deletedSessionIds: [...store.deletedSessionIds],
          },
          options,
          initialRaw,
        );
        return {
          ok: true,
          matched: matched.length,
          updatedIds: [...matchedIds],
          ...(nameSyncWarning ? { nameSyncWarning } : {}),
        };
      },
    );
  } catch (error) {
    return {
      ok: false,
      matched: 0,
      updatedIds: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function resetEmployeeActiveSession(
  employeeId: string,
  nextActiveSessionId: string,
  options?: EmployeeStoreOptions & { expected?: EmployeeRecord },
): { employee: EmployeeRecord; previousSessionId: string } | null {
  return withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const { employees } = filterAndDeduplicateEmployeesUnlocked(store, { ...options, readOnly: true });
    const idx = employees.findIndex((item) => item.id === employeeId);
    if (idx < 0) return null;
    const current = employees[idx]!;
    const previousSessionId = current.activeSessionId;
    if (options?.expected && !isDeepStrictEqual(options.expected, current)) return null;
    if (!uniqueActiveEmployee(employees, previousSessionId)) return null;
    if (!nextActiveSessionId.trim() || nextActiveSessionId.trim() !== nextActiveSessionId
      || employees.some(item => (item !== current && item.activeSessionId === nextActiveSessionId)
        || item.archivedSessionIds.includes(nextActiveSessionId))
      || isSessionDeleted(nextActiveSessionId, options)) return null;
    if (previousSessionId === nextActiveSessionId) return { employee: current, previousSessionId };
    const archived = current.archivedSessionIds.includes(previousSessionId)
      ? [...current.archivedSessionIds]
      : [...current.archivedSessionIds, previousSessionId];
    const updated: EmployeeRecord = {
      ...current,
      activeSessionId: nextActiveSessionId,
      archivedSessionIds: archived,
      updatedAt: new Date().toISOString(),
    };
    const next = [...employees];
    next[idx] = updated;
    writeEmployeesUnlocked(store, next, options, initialRaw);
    return { employee: updated, previousSessionId };
  });
}

const DEFAULT_TARGET_KNOWN_KEYS = new Set([
  'executor',
  'runtime',
  'runtimeSource',
  'providerId',
  'model',
  'modelId',
  'reasoningEffort',
]);

export interface UpdateEmployeeDefaultsPatch {
  defaultTarget: ExecutionTarget;
  permissionMode?: string;
  expectedTeamAgentId?: string;
  expectedActiveSessionId?: string;
  /** CAS guards passed from the handler's first read to detect concurrent changes. */
  expectedUpdatedAt?: string;
  expectedDefaultTargetJson?: string;
  expectedPermissionMode?: string | null;
  /** Raw store snapshot from the handler's first read to detect any concurrent write (including sibling records). */
  expectedStoreRaw?: string | null;
}

export type UpdateEmployeeDefaultsResult =
  | { ok: true; employee: EmployeeRecord }
  | {
      ok: false;
      code:
        | 'employee_not_found'
        | 'EMPLOYEE_DELETED'
        | 'employee_session_missing'
        | 'SESSION_DELETED'
        | 'team_mismatch'
        | 'employee_conflict';
      error: string;
    };

/**
 * Narrow, strict read-modify-write updater for `employee update`:
 * - Fails closed (`EmployeesStoreReadError`) on corrupt or unreadable `employees.json`.
 * - Rejects deleted, missing, duplicate-ID, dual-active-session, team-mismatch, or
 *   session-mismatch targets with zero disk writes and never clears tombstones.
 * - Preserves all unrelated employee entries verbatim, all untouched fields on the
 *   target employee, `deletedEmployeeIds` / `deletedSessionIds`, and any unknown
 *   top-level or per-employee fields.
 * - Emits only canonical `version: 1` (never both `version` and legacy `schemaVersion`).
 */
export async function updateEmployeeDefaultsInStore(
  employeeId: string,
  patch: UpdateEmployeeDefaultsPatch,
  options?: EmployeeStoreOptions,
): Promise<UpdateEmployeeDefaultsResult> {
  const id = employeeId.trim();
  const filePath = resolveEmployeesFilePath(options);
  const lockPath = `${filePath}.lock`;
  try {
    return await withFileLock(
      {
        lockPath,
        ...(options?.lockTimeoutMs !== undefined ? { timeoutMs: options.lockTimeoutMs } : {}),
      },
      async () => runLocked(),
    );
  } catch (err) {
    if (err instanceof FileBusyError) {
      return {
        ok: false,
        code: 'employee_conflict',
        error: `Employee '${id}' store is locked by another writer; retry.`,
      };
    }
    throw err;
  }

  async function runLocked(): Promise<UpdateEmployeeDefaultsResult> {
  if (!existsSync(filePath)) {
    return {
      ok: false,
      code: 'employee_not_found',
      error: `Employee '${id}' not found.`,
    };
  }

  let parsed: unknown;
  let initialRaw: string | undefined;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('employees store path is not a regular file');
      }
      const raw = stripLeadingBom(readFileSync(filePath, 'utf8'));
      initialRaw = raw;
      parsed = JSON.parse(raw) as unknown;
      lastError = undefined;
      break;
    } catch (err) {
      lastError = err;
      if (attempt < 2) {
        spinWaitMs(25 * (attempt + 1));
      }
    }
  }
  if (lastError !== undefined) {
    throw new EmployeesStoreReadError(filePath, lastError);
  }

  const isLegacyArray = Array.isArray(parsed);
  const rawObj = !isLegacyArray && parsed && typeof parsed === 'object'
    ? (parsed as Record<string, unknown>)
    : null;
  if (!isLegacyArray && !rawObj) {
    throw new EmployeesStoreReadError(filePath, new Error('employees store root must be an object or array'));
  }

  const rawEntries = isLegacyArray
    ? (parsed as unknown[])
    : Array.isArray(rawObj?.employees)
      ? (rawObj.employees as unknown[])
      : null;
  if (!rawEntries) {
    throw new EmployeesStoreReadError(filePath, new Error('employees store employees field must be an array'));
  }

  const deletedEmployeeIds = normalizeIdList(rawObj?.deletedEmployeeIds);
  const deletedSessionIds = normalizeIdList(rawObj?.deletedSessionIds);
  if (deletedEmployeeIds.includes(id)) {
    return {
      ok: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${id}' has been deleted.`,
    };
  }

  const matchingIndices: number[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = rawEntries[i];
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const recId = (item as Record<string, unknown>).id;
      if (typeof recId === 'string' && recId.trim() === id) {
        matchingIndices.push(i);
      }
    }
  }
  if (matchingIndices.length === 0) {
    return {
      ok: false,
      code: 'employee_not_found',
      error: `Employee '${id}' not found.`,
    };
  }
  if (matchingIndices.length > 1) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Duplicate employee records found for '${id}'.`,
    };
  }

  const targetIdx = matchingIndices[0]!;
  const rawTarget = rawEntries[targetIdx] as Record<string, unknown>;
  const normalizedTarget = normalizeEmployeeRecord(rawTarget);
  if (!normalizedTarget) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee record '${id}' is malformed.`,
    };
  }

  const activeSessionId = normalizedTarget.activeSessionId.trim();
  if (!activeSessionId) {
    return {
      ok: false,
      code: 'employee_session_missing',
      error: `Employee '${id}' has no active session.`,
    };
  }
  if (deletedSessionIds.includes(activeSessionId)) {
    return {
      ok: false,
      code: 'SESSION_DELETED',
      error: `Employee '${id}' active session '${activeSessionId}' has been deleted.`,
    };
  }
  if (
    patch.expectedTeamAgentId !== undefined
    && normalizedTarget.teamAgentId !== patch.expectedTeamAgentId
  ) {
    return {
      ok: false,
      code: 'team_mismatch',
      error: `Employee '${id}' team ownership changed concurrently.`,
    };
  }
  if (
    patch.expectedActiveSessionId !== undefined
    && activeSessionId !== patch.expectedActiveSessionId
  ) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee '${id}' active session changed concurrently.`,
    };
  }
  if (
    patch.expectedUpdatedAt !== undefined
    && normalizedTarget.updatedAt !== patch.expectedUpdatedAt
  ) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee '${id}' was modified concurrently (updatedAt changed).`,
    };
  }
  if (
    patch.expectedDefaultTargetJson !== undefined
    && JSON.stringify(rawTarget.defaultTarget ?? null) !== patch.expectedDefaultTargetJson
  ) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee '${id}' defaultTarget was modified concurrently.`,
    };
  }
  if (
    patch.expectedPermissionMode !== undefined
    && (normalizedTarget.permissionMode ?? null) !== patch.expectedPermissionMode
  ) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee '${id}' permissionMode was modified concurrently.`,
    };
  }
  if (
    patch.expectedStoreRaw !== undefined
    && initialRaw !== patch.expectedStoreRaw
  ) {
    return {
      ok: false,
      code: 'employee_conflict',
      error: `Employee '${id}' store changed concurrently since first read; retry.`,
    };
  }

  // Dual-active-session conflict check: refuse if another employee claims the same activeSessionId.
  for (let i = 0; i < rawEntries.length; i += 1) {
    if (i === targetIdx) continue;
    const peer = rawEntries[i];
    if (peer && typeof peer === 'object' && !Array.isArray(peer)) {
      const peerActive = (peer as Record<string, unknown>).activeSessionId;
      if (typeof peerActive === 'string' && peerActive.trim() === activeSessionId) {
        return {
          ok: false,
          code: 'employee_conflict',
          error: `Active session '${activeSessionId}' is claimed by multiple employees.`,
        };
      }
    }
  }

  // Drop every known defaultTarget key from the old raw record (so removed/stale
  // fields never survive) while preserving unknown keys that other writers own.
  const preservedTargetUnknowns: Record<string, unknown> = {};
  if (rawTarget.defaultTarget && typeof rawTarget.defaultTarget === 'object' && !Array.isArray(rawTarget.defaultTarget)) {
    for (const [key, value] of Object.entries(rawTarget.defaultTarget as Record<string, unknown>)) {
      if (!DEFAULT_TARGET_KNOWN_KEYS.has(key)) {
        preservedTargetUnknowns[key] = value;
      }
    }
  }
  const nextDefaultTarget = normalizeDefaultTargetForStore({
    ...preservedTargetUnknowns,
    ...patch.defaultTarget,
  });
  const nowIso = new Date().toISOString();
  const updatedRawTarget: Record<string, unknown> = {
    ...rawTarget,
    defaultTarget: nextDefaultTarget,
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    updatedAt: nowIso,
  };

  const nextRawEntries = rawEntries.map((entry, idx) => (idx === targetIdx ? updatedRawTarget : entry));
  const nextTopLevel: Record<string, unknown> = rawObj ? { ...rawObj } : {};
  // Never emit both `version` and legacy `schemaVersion` (Rust serde duplicate-field guard).
  delete nextTopLevel.schemaVersion;
  nextTopLevel.version = 1;
  nextTopLevel.employees = nextRawEntries;
  if (deletedEmployeeIds.length > 0) {
    nextTopLevel.deletedEmployeeIds = deletedEmployeeIds;
  }
  if (deletedSessionIds.length > 0) {
    nextTopLevel.deletedSessionIds = deletedSessionIds;
  }

  const dir = dirname(filePath);
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(nextTopLevel, null, 2)}\n`, 'utf8');
    // Snapshot CAS: a non-cooperating writer may have replaced the file after
    // our read; never rename over a changed store.
    let currentRaw: string | undefined;
    try {
      currentRaw = stripLeadingBom(readFileSync(filePath, 'utf8'));
    } catch {
      currentRaw = undefined;
    }
    if (currentRaw === undefined || currentRaw !== initialRaw) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup.
      }
      return {
        ok: false,
        code: 'employee_conflict',
        error: `Employee '${id}' store changed concurrently; retry.`,
      };
    }
    renameWithWindowsRetry(tmpPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Best-effort temp cleanup.
    }
    throw new EmployeeStoreWriteError(filePath, err);
  }

  const updatedRecord: EmployeeRecord = {
    ...normalizedTarget,
    defaultTarget: nextDefaultTarget,
    ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
    updatedAt: nowIso,
  };
  return { ok: true, employee: updatedRecord };
  }
}

/** Revert just this publication's binding, preserving any intervening desk edit. */
export function rollbackEmployeeTurn(
  previous: EmployeeRecord,
  published: EmployeeRecord,
  options?: EmployeeStoreOptions,
): void {
  withEmployeesStoreLockSync(options, () => {
    const { state: store, initialRaw } = readEmployeesStoreStrictWithSnapshotUnlocked(options);
    const current = uniqueActiveEmployee(store.employees, published.activeSessionId);
    if (!current || current.id !== previous.id || current.teamAgentId !== previous.teamAgentId
      || store.deletedEmployeeIds.includes(current.id)
      || store.deletedSessionIds.includes(previous.activeSessionId)
      || store.deletedSessionIds.includes(current.activeSessionId)
      || store.employees.some(item => item.activeSessionId === previous.activeSessionId)) return;
    if (isDeepStrictEqual(current, published)) {
      store.employees[store.employees.indexOf(current)] = previous;
    } else {
      // A later rename, policy edit or archive append owns its timestamp.
      current.activeSessionId = previous.activeSessionId;
      if (!previous.archivedSessionIds.includes(previous.activeSessionId)) {
        const added = current.archivedSessionIds.indexOf(previous.activeSessionId);
        if (added >= 0) current.archivedSessionIds.splice(added, 1);
      }
    }
    writeEmployeesStoreUnlocked(store, options, initialRaw);
  });
}

function assertNotSymlinkChain(root: string, segments: readonly string[]): void {
  let cursor = root;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    if (!existsSync(cursor)) continue;
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${cursor}`);
    }
  }
}

/**
 * Persist an employee's isolated persona file at `<workspace>/employees/<employeeId>/IDENTITY.md`.
 * Never writes into `.claude/rules/` so sibling employees and git-tracked shared rules stay clean.
 */
export function writeEmployeeIdentityFile(
  workspacePath: string,
  employeeId: string,
  content: string,
): string {
  if (!isSafeEmployeeIdentifier(employeeId)) {
    throw new Error(`Invalid employeeId: ${employeeId}`);
  }
  assertNotSymlinkChain(workspacePath, ['employees', employeeId, 'IDENTITY.md']);
  const dir = join(workspacePath, 'employees', employeeId);
  mkdirSync(dir, { recursive: true });
  const targetPath = join(dir, 'IDENTITY.md');
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, targetPath);
  return targetPath;
}

/**
 * Best-effort cleanup of an employee's isolated `<workspace>/employees/<employeeId>/IDENTITY.md`
 * written during a failed `employee hire` attempt, removing the per-employee directory if empty.
 */
export function removeEmployeeIdentityFile(
  workspacePath: string,
  employeeId: string,
): boolean {
  if (!workspacePath || !isSafeEmployeeIdentifier(employeeId)) {
    return false;
  }
  try {
    assertNotSymlinkChain(workspacePath, ['employees', employeeId, 'IDENTITY.md']);
    const dir = join(workspacePath, 'employees', employeeId);
    const targetPath = join(dir, 'IDENTITY.md');
    let removed = false;
    if (existsSync(targetPath) && !lstatSync(targetPath).isSymbolicLink()) {
      unlinkSync(targetPath);
      removed = true;
    }
    if (existsSync(dir) && !lstatSync(dir).isSymbolicLink()) {
      const remaining = readdirSync(dir);
      if (remaining.length === 0) {
        rmdirSync(dir);
      }
    }
    return removed;
  } catch {
    return false;
  }
}
