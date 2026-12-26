/**
 * Persistent Employee roster types (ISS-005).
 *
 * Naming boundary:
 * - Local Agent Team domain uses `AgentTeam*` / `Employee*` prefixes.
 * - Cloud multi-tenant domain retains `HubTeam*` prefixes.
 * - Never introduce a bare `Team` interface/type.
 */

export type EmployeeTier = 'lead' | 'coordinator' | 'executor';

export function isEmployeeTier(value: unknown): value is EmployeeTier {
  return value === 'lead' || value === 'coordinator' || value === 'executor';
}

export interface CoordinatorGuardrails {
  forbidDirectCodeWrites?: boolean;
  noWaitDispatch?: boolean;
}

export function normalizeCoordinatorGuardrails(value: unknown): CoordinatorGuardrails | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const policy = value as CoordinatorGuardrails;
  if (policy.forbidDirectCodeWrites !== true && policy.noWaitDispatch !== true) return undefined;
  return {
    ...(policy.forbidDirectCodeWrites === true ? { forbidDirectCodeWrites: true } : {}),
    ...(policy.noWaitDispatch === true ? { noWaitDispatch: true } : {}),
  };
}

export interface EmployeeDefaultTarget {
  runtime?: string;
  executor?: string;
  providerId?: string;
  model?: string;
  modelId?: string;
  reasoningEffort?: string;
  runtimeSource?: string;
}

export type EmployeeSessionKind = 'employee' | 'automation' | 'ephemeral';

export interface EmployeeRecord {
  /** Stable employee ID; migrated active sessions inherit their original sessionId. */
  id: string;
  /** Owning team's AgentConfig.id. */
  teamAgentId: string;
  /** Display name of the employee. */
  name: string;
  /** Optional role title / responsibility label. */
  roleTitle?: string;
  /** Optional persisted hierarchy pool tier (decoupled from forbidDirectCodeWrites). */
  tier?: EmployeeTier;
  /** Optional per-employee default execution target (runtime/provider/model/reasoningEffort). */
  defaultTarget?: EmployeeDefaultTarget;
  /** Optional per-employee default permission mode. */
  coordinatorGuardrails?: CoordinatorGuardrails;
  permissionMode?: string;
  /** Optional preferred mounted working directory ID (from `Project.workingDirectories`). */
  workdirId?: string;
  /** Current active main conversation Session ID. */
  activeSessionId: string;
  /** Archived prior turn Session IDs preserved across turn resets. */
  archivedSessionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CreateEmployeeInput {
  id?: string;
  teamAgentId: string;
  name: string;
  roleTitle?: string;
  tier?: EmployeeTier;
  defaultTarget?: EmployeeDefaultTarget;
  coordinatorGuardrails?: CoordinatorGuardrails;
  permissionMode?: string;
  workdirId?: string;
  activeSessionId: string;
}

export interface UpdateEmployeePatch {
  name?: string;
  roleTitle?: string | null;
  tier?: EmployeeTier | null;
  defaultTarget?: EmployeeDefaultTarget | null;
  coordinatorGuardrails?: CoordinatorGuardrails | null;
  permissionMode?: string | null;
  workdirId?: string | null;
  activeSessionId?: string;
}

/** Optional incremental fields linking a SessionMetadata record to an Employee. */
export interface SessionEmployeeLink {
  employeeId?: string;
  sessionKind?: EmployeeSessionKind;
}
