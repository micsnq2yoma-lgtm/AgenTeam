import { isGroupPeer } from '../../shared/imGroupPeer';
import { normalizeCoordinatorGuardrails, type CoordinatorGuardrails } from '../../shared/types/employee';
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
import { withFileLock, withFileLockSync } from '../utils/file-lock';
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
  return {
    id: obj.id,
    teamAgentId,
    name: obj.name.trim(),
    ...(isNonEmptyString(obj.roleTitle) ? { roleTitle: obj.roleTitle.trim() } : {}),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(coordinatorGuardrails ? { coordinatorGuardrails } : {}),
    ...(isNonEmptyString(obj.permissionMode) ? { permissionMode: obj.permissionMode.trim() } : {}),
    ...(isNonEmptyString(obj.workdirId) ? { workdirId: obj.workdirId.trim() } : {}),
    activeSessionId: obj.activeSessionId.trim(),
    archivedSessionIds,
    createdAt: isNonEmptyString(obj.createdAt) ? obj.createdAt : nowIso,
    updatedAt: isNonEmptyString(obj.updatedAt) ? obj.updatedAt : nowIso,
  };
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

/**
 * Strict reader for `employees.json`: retries transient read/parse failures with
 * short backoff and throws `EmployeesStoreReadError` if an existing store file
 * still cannot be read or parsed, preventing read-modify-write callers from
 * wiping the roster with an empty store.
 */
export function readEmployeesStoreStrict(options?: EmployeeStoreOptions): EmployeesStoreState {
  const filePath = resolveEmployeesFilePath(options);
  if (!existsSync(filePath)) {
    return emptyEmployeesStoreState();
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const stat = lstatSync(filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error('employees store path is not a regular file');
      }
      const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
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
        version,
        employees,
        deletedEmployeeIds: normalizeIdList(obj?.deletedEmployeeIds),
        deletedSessionIds: normalizeIdList(obj?.deletedSessionIds),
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
  op: () => T,
): T {
  const lockPath = employeesStoreLockPath(options);
  if (activeSyncLockPaths.has(lockPath)) {
    return op();
  }
  ensureEmployeesStoreDir(options);
  return withFileLockSync(
    {
      lockPath,
      timeoutMs: EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
      staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
      pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
    },
    () => {
      activeSyncLockPaths.add(lockPath);
      try {
        return op();
      } finally {
        activeSyncLockPaths.delete(lockPath);
      }
    },
  );
}

function writeEmployeesStoreUnlocked(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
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
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameWithWindowsRetry(tmpPath, filePath);
}

export function writeEmployeesStore(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
): void {
  withEmployeesStoreLockSync(options, () => {
    writeEmployeesStoreUnlocked(store, options);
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

function writeEmployeesUnlocked(
  employees: readonly EmployeeRecord[],
  options?: EmployeeStoreOptions,
): void {
  const existing = readEmployeesStoreStrict(options);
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
  );
}

function readVisibleEmployeesFromStore(
  store: EmployeesStoreState,
  options?: EmployeeStoreOptions,
): EmployeeRecord[] {
  let visible = store.employees;
  if (store.deletedEmployeeIds.length > 0 || store.deletedSessionIds.length > 0) {
    const deletedEmpSet = new Set(store.deletedEmployeeIds);
    const deletedSessSet = new Set(store.deletedSessionIds);
    const protectedIds = reassignedDesks(store, options);
    visible = store.employees.filter(
      (emp) => !deletedEmpSet.has(emp.id) && (!deletedSessSet.has(emp.activeSessionId) || protectedIds.has(emp.id)),
    );
  }
  const { employees: deduplicated, renamed } = deduplicateTeamEmployeeNames(visible);
  if (renamed.length > 0 && !options?.readOnly) {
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

export function writeEmployees(
  employees: readonly EmployeeRecord[],
  options?: EmployeeStoreOptions,
): void {
  withEmployeesStoreLockSync(options, () => {
    writeEmployeesUnlocked(employees, options);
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
    const store = readEmployeesStoreStrict(options);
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
    const store = readEmployeesStoreStrict(options);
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
  return readEmployees(options).find((employee) => employee.activeSessionId === sid);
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

export function assertUniqueEmployeeNameForSessionRename(
  sessionId: string,
  candidateName: string,
  options?: EmployeeStoreOptions,
): EmployeeRecord | null {
  const sid = sessionId.trim();
  const trimmedName = candidateName.trim();
  if (!sid || !trimmedName) return null;
  const employees = readEmployees(options);
  const current = employees.find((item) => item.activeSessionId === sid);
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
  const employees = readEmployees(options);
  const current = employees.find((item) => item.activeSessionId === sid);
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
    const employees = readEmployeesStrict(options);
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
    writeEmployeesUnlocked(next, options);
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
    const employees = readEmployeesStrict(options);
    const next = employees.filter((item) => item.id !== id);
    if (next.length === employees.length) return false;
    writeEmployeesUnlocked(next, options);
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
    const store = readEmployeesStoreStrict(options);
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
    const employees = readEmployeesStrict(options);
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
    writeEmployeesUnlocked(next, options);
    return updated;
  });
}

const DEFAULT_EMPLOYEE_PLACEHOLDER_NAMES = new Set([
  'New Chat',
  'New Tab',
  '新对话',
  '未命名智能体',
]);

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
    const employees = readEmployeesStrict(options);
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
    writeEmployeesUnlocked(next, options);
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
        timeoutMs: EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
        staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
        pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
      },
      async () => {
        const store = readEmployeesStoreStrict(options);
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
        timeoutMs: EMPLOYEES_STORE_LOCK_TIMEOUT_MS,
        staleMs: EMPLOYEES_STORE_LOCK_STALE_MS,
        pollMs: EMPLOYEES_STORE_LOCK_POLL_MS,
      },
      async () => {
        const store = readEmployeesStoreStrict(options);
        const protectedIds = reassignedDesks(store, options);
        const matched = store.employees.filter(
          (employee) => employee.activeSessionId === source && isVisibleEmployeeInStore(store, employee, protectedIds),
        );
        if (matched.length === 0) {
          return { ok: true, matched: 0, updatedIds: [] };
        }
        const updatedAt = new Date().toISOString();
        const matchedIds = new Set(matched.map((employee) => employee.id));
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
            deletedEmployeeIds: store.deletedEmployeeIds,
            deletedSessionIds: store.deletedSessionIds,
          },
          options,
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
  options?: EmployeeStoreOptions,
): { employee: EmployeeRecord; previousSessionId: string } | null {
  return withEmployeesStoreLockSync(options, () => {
    const employees = readEmployeesStrict(options);
    const idx = employees.findIndex((item) => item.id === employeeId);
    if (idx < 0) return null;
    const current = employees[idx]!;
    const previousSessionId = current.activeSessionId;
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
    writeEmployeesUnlocked(next, options);
    return { employee: updated, previousSessionId };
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
