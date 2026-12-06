/**
 * Persistent Employee roster types (ISS-005).
 *
 * Naming boundary:
 * - Local Agent Team domain uses `AgentTeam*` / `Employee*` prefixes.
 * - Cloud multi-tenant domain retains `HubTeam*` prefixes.
 * - Never introduce a bare `Team` interface/type.
 */

export interface EmployeeDefaultTarget {
  runtime?: string;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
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
  /** Optional per-employee default execution target (runtime/provider/model/reasoningEffort). */
  defaultTarget?: EmployeeDefaultTarget;
  /** Optional per-employee default permission mode. */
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
  defaultTarget?: EmployeeDefaultTarget;
  permissionMode?: string;
  workdirId?: string;
  activeSessionId: string;
}

export interface UpdateEmployeePatch {
  name?: string;
  roleTitle?: string | null;
  defaultTarget?: EmployeeDefaultTarget | null;
  permissionMode?: string | null;
  workdirId?: string | null;
  activeSessionId?: string;
}

/** Optional incremental fields linking a SessionMetadata record to an Employee. */
export interface SessionEmployeeLink {
  employeeId?: string;
  sessionKind?: EmployeeSessionKind;
}
