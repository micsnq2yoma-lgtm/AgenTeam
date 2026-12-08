import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { ExecutionTarget } from '../../shared/executionTarget';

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
  permissionMode?: string;
  workdirId?: string;
  activeSessionId: string;
  archivedSessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface EmployeesStoreFile {
  schemaVersion: 1;
  employees: EmployeeRecord[];
}

export interface EmployeeStoreOptions {
  /** Override `~/.agenteam` root directory (used in tests or custom installations). */
  homeDir?: string;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeEmployeeIdentifier(value: unknown): value is string {
  return typeof value === 'string' && SAFE_ID_PATTERN.test(value);
}

/**
 * Resolve the AgenTeam home directory (`~/.agenteam` by default).
 * Respects explicit option override first, then `AGENTEAM_HOME` env var.
 */
export function resolveAgenTeamHomeDir(homeDirOverride?: string): string {
  const explicit = homeDirOverride?.trim();
  if (explicit) return resolve(explicit);
  const envHome = process.env.AGENTEAM_HOME?.trim();
  if (envHome) return resolve(envHome);
  return join(homedir(), '.agenteam');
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
    || !isNonEmptyString(obj.teamAgentId)
    || !isNonEmptyString(obj.name)
    || !isNonEmptyString(obj.activeSessionId)
  ) {
    return null;
  }
  const nowIso = new Date().toISOString();
  const archivedSessionIds = Array.isArray(obj.archivedSessionIds)
    ? obj.archivedSessionIds.filter((item): item is string => isNonEmptyString(item))
    : [];
  const defaultTarget =
    obj.defaultTarget && typeof obj.defaultTarget === 'object'
      ? (obj.defaultTarget as ExecutionTarget)
      : undefined;
  return {
    id: obj.id,
    teamAgentId: obj.teamAgentId.trim(),
    name: obj.name.trim(),
    ...(isNonEmptyString(obj.roleTitle) ? { roleTitle: obj.roleTitle.trim() } : {}),
    ...(defaultTarget ? { defaultTarget } : {}),
    ...(isNonEmptyString(obj.permissionMode) ? { permissionMode: obj.permissionMode.trim() } : {}),
    ...(isNonEmptyString(obj.workdirId) ? { workdirId: obj.workdirId.trim() } : {}),
    activeSessionId: obj.activeSessionId.trim(),
    archivedSessionIds,
    createdAt: isNonEmptyString(obj.createdAt) ? obj.createdAt : nowIso,
    updatedAt: isNonEmptyString(obj.updatedAt) ? obj.updatedAt : nowIso,
  };
}

export function readEmployees(options?: EmployeeStoreOptions): EmployeeRecord[] {
  const filePath = resolveEmployeesFilePath(options);
  if (!existsSync(filePath)) return [];
  try {
    const stat = lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return [];
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(raw) as unknown;
    const entries = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { employees?: unknown }).employees)
        ? (parsed as { employees: unknown[] }).employees
        : [];
    const result: EmployeeRecord[] = [];
    for (const item of entries) {
      const normalized = normalizeEmployeeRecord(item);
      if (normalized) result.push(normalized);
    }
    return result;
  } catch {
    return [];
  }
}

export function writeEmployees(
  employees: readonly EmployeeRecord[],
  options?: EmployeeStoreOptions,
): void {
  const filePath = resolveEmployeesFilePath(options);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const payload: EmployeesStoreFile = {
    schemaVersion: 1,
    employees: [...employees],
  };
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  renameSync(tmpPath, filePath);
}

export function listEmployees(
  filter?: { teamAgentId?: string },
  options?: EmployeeStoreOptions,
): EmployeeRecord[] {
  const all = readEmployees(options);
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

export function createEmployeeId(): string {
  return `emp-${randomUUID().slice(0, 8)}`;
}

export function upsertEmployee(
  record: EmployeeRecord,
  options?: EmployeeStoreOptions,
): EmployeeRecord {
  const employees = readEmployees(options);
  const idx = employees.findIndex((item) => item.id === record.id);
  const next = [...employees];
  if (idx >= 0) {
    next[idx] = record;
  } else {
    next.push(record);
  }
  writeEmployees(next, options);
  return record;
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
  options?: EmployeeStoreOptions & { onlyIfDefaultOrMatches?: string },
): EmployeeRecord | null {
  const sid = sessionId.trim();
  const trimmedName = nextName.trim();
  if (!sid || !trimmedName) return null;

  const employees = readEmployees(options);
  const idx = employees.findIndex((item) => item.activeSessionId === sid);
  if (idx < 0) return null;

  const current = employees[idx]!;
  if (current.name === trimmedName) return current;

  if (options?.onlyIfDefaultOrMatches !== undefined) {
    const prevTitle = options.onlyIfDefaultOrMatches.trim();
    const isReplaceable =
      DEFAULT_EMPLOYEE_PLACEHOLDER_NAMES.has(current.name)
      || (prevTitle.length > 0 && current.name === prevTitle);
    if (!isReplaceable) return null;
  }

  const updated: EmployeeRecord = {
    ...current,
    name: trimmedName,
    updatedAt: new Date().toISOString(),
  };
  const next = [...employees];
  next[idx] = updated;
  writeEmployees(next, options);
  return updated;
}

export function resetEmployeeActiveSession(
  employeeId: string,
  nextActiveSessionId: string,
  options?: EmployeeStoreOptions,
): { employee: EmployeeRecord; previousSessionId: string } | null {
  const employees = readEmployees(options);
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
  writeEmployees(next, options);
  return { employee: updated, previousSessionId };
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
