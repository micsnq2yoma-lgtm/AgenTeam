import { uniqueActiveEmployee } from '../../../shared/activeEmployee';
import { normalizeCoordinatorGuardrails, type CoordinatorGuardrails } from '../../../shared/types/employee';
import { invoke } from '@tauri-apps/api/core';

import {
  EMPLOYEE_NAME_DUPLICATE_CODE,
  findDuplicateEmployeeInTeam,
  formatDuplicateEmployeeNameError,
} from '../../../shared/employeeName';
import { isTauriEnvironment } from '@/utils/browserMock';

export interface EmployeeDefaultTarget {
  runtime?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
}

export interface EmployeeRecord {
  id: string;
  teamAgentId: string;
  name: string;
  roleTitle?: string;
  defaultTarget?: EmployeeDefaultTarget;
  coordinatorGuardrails?: CoordinatorGuardrails;
  permissionMode?: string;
  activeSessionId: string;
  archivedSessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateEmployeeInput {
  teamAgentId: string;
  name: string;
  roleTitle?: string;
  defaultTarget?: EmployeeDefaultTarget;
  coordinatorGuardrails?: CoordinatorGuardrails;
  permissionMode?: string;
  activeSessionId?: string;
}

export interface UpdateEmployeePatch {
  name?: string;
  roleTitle?: string | null;
  defaultTarget?: EmployeeDefaultTarget | null;
  coordinatorGuardrails?: CoordinatorGuardrails | null;
  permissionMode?: string | null;
  activeSessionId?: string;
}

// In-memory fallback store used in browser preview / non-Tauri environments.
const fallbackEmployees = new Map<string, EmployeeRecord>();
let fallbackSequence = 0;

// Shared app-level employee projection store (non-React so services never import hooks/).
const EMPTY_EMPLOYEES: readonly EmployeeRecord[] = [];
let cachedEmployees: readonly EmployeeRecord[] = EMPTY_EMPLOYEES;
let deletedSessions: ReadonlySet<string> = new Set();
let sidebarSubscribers = 0;

export function getDeletedSessionsSnapshot(): ReadonlySet<string> {
  return deletedSessions;
}

export function subscribeDeletedSessions(listener: () => void): () => void {
  employeeListeners.add(listener);
  if (++sidebarSubscribers === 1) void refreshEmployees({ force: true });
  return () => {
    sidebarSubscribers--;
    employeeListeners.delete(listener);
  };
}

let hasLoadedFullList = false;
let employeeStoreGeneration = 0;
let inFlightRefresh: Promise<readonly EmployeeRecord[]> | null = null;
const employeeListeners = new Set<() => void>();

function notifyEmployeeListeners(): void {
  for (const listener of employeeListeners) {
    listener();
  }
}

function setCachedEmployees(next: readonly EmployeeRecord[]): void {
  cachedEmployees = next;
  notifyEmployeeListeners();
}

function scheduleFullReloadIfIncomplete(): void {
  if (hasLoadedFullList) return;
  if (employeeListeners.size === 0 && inFlightRefresh === null) return;
  void refreshEmployees({ force: true });
}

function upsertCachedEmployee(record: EmployeeRecord): void {
  employeeStoreGeneration += 1;
  const index = cachedEmployees.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    const next = [...cachedEmployees];
    next[index] = record;
    setCachedEmployees(next);
  } else {
    setCachedEmployees([...cachedEmployees, record]);
  }
  scheduleFullReloadIfIncomplete();
}

function removeCachedEmployee(employeeId: string): void {
  employeeStoreGeneration += 1;
  const removed = cachedEmployees.find((item) => item.id === employeeId);
  const remaining = cachedEmployees.filter((item) => item.id !== employeeId);
  if (removed) {
    const retired = [removed.activeSessionId, ...(removed.archivedSessionIds ?? [])]
      .filter((id) => !remaining.some((employee) => employee.activeSessionId === id));
    deletedSessions = new Set([...deletedSessions, ...retired]);
  }
  setCachedEmployees(remaining);
  scheduleFullReloadIfIncomplete();
}

/**
 * Optimistically reflect a session rename on any employee currently bound to
 * `sessionId` across all subscribed views (GlobalSidebar, Chat, TeamOffice),
 * while the caller triggers `refreshEmployees()` to reconcile with disk.
 */
export function applyOptimisticEmployeeNameForSession(sessionId: string, nextName: string): void {
  const trimmedSessionId = sessionId.trim();
  const trimmedName = nextName.trim();
  if (!trimmedSessionId || !trimmedName || !uniqueActiveEmployee(cachedEmployees, trimmedSessionId)) return;
  let changed = false;
  const next = cachedEmployees.map((emp) => {
    if (emp.activeSessionId === trimmedSessionId && emp.name !== trimmedName) {
      changed = true;
      return { ...emp, name: trimmedName };
    }
    return emp;
  });
  if (!changed) return;
  employeeStoreGeneration += 1;
  setCachedEmployees(next);
}

function nextFallbackId(prefix: string): string {
  fallbackSequence += 1;
  return `${prefix}-${fallbackSequence}`;
}

function cleanDefaultTarget(target?: EmployeeDefaultTarget | null): EmployeeDefaultTarget | undefined {
  if (!target) return undefined;
  const cleaned: EmployeeDefaultTarget = {};
  if (target.runtime?.trim()) cleaned.runtime = target.runtime.trim();
  if (target.providerId?.trim()) cleaned.providerId = target.providerId.trim();
  if (target.model?.trim()) cleaned.model = target.model.trim();
  if (target.reasoningEffort?.trim()) cleaned.reasoningEffort = target.reasoningEffort.trim();
  return Object.keys(cleaned).length > 0 ? cleaned : undefined;
}

export function __resetEmployeeStoreForTest(): void {
  deletedSessions = new Set();
  cachedEmployees = EMPTY_EMPLOYEES;
  hasLoadedFullList = false;
  employeeStoreGeneration = 0;
  inFlightRefresh = null;
  notifyEmployeeListeners();
}

export function resetFallbackEmployeeStore(): void {
  fallbackEmployees.clear();
  fallbackSequence = 0;
  __resetEmployeeStoreForTest();
}

export function getEmployeesSnapshot(): readonly EmployeeRecord[] {
  return cachedEmployees;
}

export function refreshEmployees(options?: { force?: boolean }): Promise<readonly EmployeeRecord[]> {
  if (!options?.force && inFlightRefresh) {
    return inFlightRefresh;
  }
  const generation = ++employeeStoreGeneration;
  const request = listEmployees()
    .then(async (records) => {
      // Read after listEmployees has completed any startup migration. Publish
      // both projections together, discarding late reads after local mutations.
      if (generation !== employeeStoreGeneration) return cachedEmployees;
      const ids = sidebarSubscribers && isTauriEnvironment()
        ? await invoke<string[]>('cmd_list_deleted_employee_sessions')
        : undefined;
      if (generation !== employeeStoreGeneration) return cachedEmployees;
      if (!Array.isArray(records)) return cachedEmployees;
      if (Array.isArray(ids)) deletedSessions = new Set(ids);
      hasLoadedFullList = true;
      setCachedEmployees(records);
      return cachedEmployees;
    })
    .catch(() => cachedEmployees)
    .finally(() => {
      if (inFlightRefresh === request) {
        inFlightRefresh = null;
      }
    });
  inFlightRefresh = request;
  return request;
}

function ensureEmployeesLoaded(): void {
  if (hasLoadedFullList || inFlightRefresh) return;
  void refreshEmployees();
}

export function subscribeEmployees(listener: () => void): () => void {
  employeeListeners.add(listener);
  ensureEmployeesLoaded();
  return () => {
    employeeListeners.delete(listener);
  };
}

export async function listEmployees(teamAgentId?: string): Promise<EmployeeRecord[]> {
  if (isTauriEnvironment()) {
    return invoke<EmployeeRecord[]>('cmd_list_employees', teamAgentId ? { teamAgentId } : {});
  }
  const records = Array.from(fallbackEmployees.values());
  return teamAgentId ? records.filter((item) => item.teamAgentId === teamAgentId) : records;
}

export async function createEmployee(input: CreateEmployeeInput): Promise<EmployeeRecord> {
  const normalized: CreateEmployeeInput = {
    teamAgentId: input.teamAgentId,
    name: input.name.trim(),
    ...(input.roleTitle?.trim() ? { roleTitle: input.roleTitle.trim() } : {}),
    ...(cleanDefaultTarget(input.defaultTarget) ? { defaultTarget: cleanDefaultTarget(input.defaultTarget) } : {}),
    ...(input.coordinatorGuardrails ? { coordinatorGuardrails: normalizeCoordinatorGuardrails(input.coordinatorGuardrails) } : {}),
    ...(input.permissionMode?.trim() ? { permissionMode: input.permissionMode.trim() } : {}),
    ...(input.activeSessionId?.trim() ? { activeSessionId: input.activeSessionId.trim() } : {}),
  };

  if (isTauriEnvironment()) {
    const created = await invoke<EmployeeRecord>('cmd_create_employee', { input: normalized });
    upsertCachedEmployee(created);
    return created;
  }

  const existingInTeam = Array.from(fallbackEmployees.values());
  if (findDuplicateEmployeeInTeam(existingInTeam, normalized.teamAgentId, normalized.name)) {
    const err = new Error(formatDuplicateEmployeeNameError(normalized.name)) as Error & { code?: string };
    err.code = EMPLOYEE_NAME_DUPLICATE_CODE;
    throw err;
  }

  const now = new Date().toISOString();
  const id = nextFallbackId('emp');
  const record: EmployeeRecord = {
    id,
    teamAgentId: normalized.teamAgentId,
    name: normalized.name,
    ...(normalized.roleTitle ? { roleTitle: normalized.roleTitle } : {}),
    ...(normalized.defaultTarget ? { defaultTarget: normalized.defaultTarget } : {}),
    ...(normalized.coordinatorGuardrails ? { coordinatorGuardrails: normalized.coordinatorGuardrails } : {}),
    ...(normalized.permissionMode ? { permissionMode: normalized.permissionMode } : {}),
    activeSessionId: normalized.activeSessionId ?? nextFallbackId('session'),
    archivedSessionIds: [],
    createdAt: now,
    updatedAt: now,
  };
  fallbackEmployees.set(record.id, record);
  const copy = { ...record };
  upsertCachedEmployee(copy);
  return copy;
}

export async function updateEmployee(employeeId: string, patch: UpdateEmployeePatch): Promise<EmployeeRecord> {
  if (isTauriEnvironment()) {
    const updated = await invoke<EmployeeRecord>('cmd_update_employee', { employeeId, patch });
    upsertCachedEmployee(updated);
    return updated;
  }

  const existing = fallbackEmployees.get(employeeId);
  if (!existing) {
    throw new Error(`Employee not found: ${employeeId}`);
  }

  if (patch.name !== undefined) {
    const trimmedName = patch.name.trim();
    if (!trimmedName) {
      throw new Error('智能体名称不能为空');
    }
    const existingInTeam = Array.from(fallbackEmployees.values());
    if (findDuplicateEmployeeInTeam(existingInTeam, existing.teamAgentId, trimmedName, employeeId)) {
      const err = new Error(formatDuplicateEmployeeNameError(trimmedName)) as Error & { code?: string };
      err.code = EMPLOYEE_NAME_DUPLICATE_CODE;
      throw err;
    }
  }

  const next: EmployeeRecord = {
    ...existing,
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.activeSessionId !== undefined ? { activeSessionId: patch.activeSessionId } : {}),
    updatedAt: new Date().toISOString(),
  };

  if (patch.roleTitle === null) {
    delete next.roleTitle;
  } else if (patch.roleTitle !== undefined) {
    const trimmed = patch.roleTitle.trim();
    if (trimmed) next.roleTitle = trimmed;
    else delete next.roleTitle;
  }

  if (patch.defaultTarget === null) {
    delete next.defaultTarget;
  } else if (patch.defaultTarget !== undefined) {
    const cleaned = cleanDefaultTarget(patch.defaultTarget);
    if (cleaned) next.defaultTarget = cleaned;
    else delete next.defaultTarget;
  }

  if (patch.coordinatorGuardrails !== undefined) {
    const policy = normalizeCoordinatorGuardrails(patch.coordinatorGuardrails);
    if (policy) next.coordinatorGuardrails = policy;
    else delete next.coordinatorGuardrails;
  }
  if (patch.permissionMode === null) {
    delete next.permissionMode;
  } else if (patch.permissionMode !== undefined) {
    const trimmed = patch.permissionMode.trim();
    if (trimmed) next.permissionMode = trimmed;
    else delete next.permissionMode;
  }

  fallbackEmployees.set(employeeId, next);
  const copy = { ...next };
  upsertCachedEmployee(copy);
  return copy;
}

export async function deleteEmployee(employeeId: string): Promise<boolean> {
  if (isTauriEnvironment()) {
    const result = await invoke<boolean | null>('cmd_delete_employee', { employeeId });
    if (result === false) return false;
    removeCachedEmployee(employeeId);
    return true; // Rust Result<(), String> resolves to null on success.
  }
  const removed = fallbackEmployees.delete(employeeId);
  if (removed) {
    removeCachedEmployee(employeeId);
  }
  return removed;
}

export async function resetEmployeeTurn(employeeId: string, newSessionId: string): Promise<EmployeeRecord> {
  if (isTauriEnvironment()) {
    const updated = await invoke<EmployeeRecord>('cmd_reset_employee_turn', { employeeId, newSessionId });
    upsertCachedEmployee(updated);
    return updated;
  }

  const existing = fallbackEmployees.get(employeeId);
  if (!existing) {
    throw new Error(`Employee not found: ${employeeId}`);
  }

  const archived = existing.activeSessionId && existing.activeSessionId !== newSessionId
    ? [...existing.archivedSessionIds, existing.activeSessionId]
    : [...existing.archivedSessionIds];

  const next: EmployeeRecord = {
    ...existing,
    activeSessionId: newSessionId,
    archivedSessionIds: archived,
    updatedAt: new Date().toISOString(),
  };
  fallbackEmployees.set(employeeId, next);
  const copy = { ...next };
  upsertCachedEmployee(copy);
  return copy;
}
