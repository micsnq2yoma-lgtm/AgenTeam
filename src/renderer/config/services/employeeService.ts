import { invoke } from '@tauri-apps/api/core';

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
  permissionMode?: string;
  activeSessionId?: string;
}

export interface UpdateEmployeePatch {
  name?: string;
  roleTitle?: string | null;
  defaultTarget?: EmployeeDefaultTarget | null;
  permissionMode?: string | null;
  activeSessionId?: string;
}

// In-memory fallback store used in browser preview / non-Tauri environments.
const fallbackEmployees = new Map<string, EmployeeRecord>();
let fallbackSequence = 0;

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

export function resetFallbackEmployeeStore(): void {
  fallbackEmployees.clear();
  fallbackSequence = 0;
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
    ...(input.permissionMode?.trim() ? { permissionMode: input.permissionMode.trim() } : {}),
    ...(input.activeSessionId?.trim() ? { activeSessionId: input.activeSessionId.trim() } : {}),
  };

  if (isTauriEnvironment()) {
    return invoke<EmployeeRecord>('cmd_create_employee', { input: normalized });
  }

  const now = new Date().toISOString();
  const id = nextFallbackId('emp');
  const record: EmployeeRecord = {
    id,
    teamAgentId: normalized.teamAgentId,
    name: normalized.name,
    ...(normalized.roleTitle ? { roleTitle: normalized.roleTitle } : {}),
    ...(normalized.defaultTarget ? { defaultTarget: normalized.defaultTarget } : {}),
    ...(normalized.permissionMode ? { permissionMode: normalized.permissionMode } : {}),
    activeSessionId: normalized.activeSessionId ?? nextFallbackId('session'),
    archivedSessionIds: [],
    createdAt: now,
    updatedAt: now,
  };
  fallbackEmployees.set(record.id, record);
  return { ...record };
}

export async function updateEmployee(employeeId: string, patch: UpdateEmployeePatch): Promise<EmployeeRecord> {
  if (isTauriEnvironment()) {
    return invoke<EmployeeRecord>('cmd_update_employee', { employeeId, patch });
  }

  const existing = fallbackEmployees.get(employeeId);
  if (!existing) {
    throw new Error(`Employee not found: ${employeeId}`);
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

  if (patch.permissionMode === null) {
    delete next.permissionMode;
  } else if (patch.permissionMode !== undefined) {
    const trimmed = patch.permissionMode.trim();
    if (trimmed) next.permissionMode = trimmed;
    else delete next.permissionMode;
  }

  fallbackEmployees.set(employeeId, next);
  return { ...next };
}

export async function deleteEmployee(employeeId: string): Promise<boolean> {
  if (isTauriEnvironment()) {
    return invoke<boolean>('cmd_delete_employee', { employeeId });
  }
  return fallbackEmployees.delete(employeeId);
}

export async function resetEmployeeTurn(employeeId: string, newSessionId: string): Promise<EmployeeRecord> {
  if (isTauriEnvironment()) {
    return invoke<EmployeeRecord>('cmd_reset_employee_turn', { employeeId, newSessionId });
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
  return { ...next };
}
