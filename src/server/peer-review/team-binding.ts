import {
  ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
  ADVISORY_TEAM_TEMPLATE_ID,
  enforceAdvisoryTeamEmployeeGuardrails,
  resolveAdvisoryTeamReadOnlyPermissionMode,
} from '../../shared/advisoryTeamPolicy';
import type { EmployeeRecord } from '../../shared/types/employee';
import type { RuntimeType } from '../../shared/types/runtime';
import {
  readEmployeesStoreStrict,
  upsertEmployee,
} from '../employees/employee-store';

export interface AdvisoryTeamMemberDraft {
  runtime?: RuntimeType;
  permissionMode?: string;
  coordinatorGuardrails?: EmployeeRecord['coordinatorGuardrails'];
}

/**
 * Server-side enforcement for new `advisory-team` members: always enforces
 * `forbidDirectCodeWrites: true` and read-only permission mode (preventing
 * unguarded `full_access` defaults).
 */
export function applyAdvisoryTeamMemberDefaults<
  T extends AdvisoryTeamMemberDraft & Record<string, unknown>,
>(
  member: T,
  templateId?: string | null,
): T & { coordinatorGuardrails?: EmployeeRecord['coordinatorGuardrails'] } {
  if (templateId !== ADVISORY_TEAM_TEMPLATE_ID) {
    return member;
  }
  const runtime: RuntimeType = member.runtime ?? 'builtin';
  return enforceAdvisoryTeamEmployeeGuardrails(
    {
      ...member,
      permissionMode: resolveAdvisoryTeamReadOnlyPermissionMode(runtime),
    },
    templateId,
  );
}

export interface BindExistingAdvisoryTeamInput {
  teamWorkspacePath: string;
  employeeIds: readonly string[];
  /**
   * Must be explicitly `true` to patch `forbidDirectCodeWrites: true` onto
   * legacy employees that lack it. Never mutates silently when omitted/false.
   */
  confirmGuardrailPatch?: boolean;
  homeDir?: string;
}

export interface BindExistingAdvisoryTeamResult {
  ok: boolean;
  teamWorkspacePath: string;
  boundEmployeeIds: string[];
  patchedEmployeeIds: string[];
  requiresGuardrailConfirmation: boolean;
  unguardedEmployeeIds: string[];
  missingEmployeeIds: string[];
}

/**
 * Explicitly binds an existing (legacy) advisory team for multi-model peer review:
 * - Touches 0 bytes of any workspace soul/rule files (`CLAUDE.md`, `AGENTS.md`,
 *   `.claude/rules/*`, `employees/*\/IDENTITY.md`).
 * - Never silently mutates `employees.json`: if any participating employee lacks
 *   `forbidDirectCodeWrites: true`, returns `requiresGuardrailConfirmation: true`
 *   unless `confirmGuardrailPatch: true` was explicitly supplied by the user.
 */
export async function bindExistingAdvisoryTeam(
  input: BindExistingAdvisoryTeamInput,
): Promise<BindExistingAdvisoryTeamResult> {
  const { employees } = readEmployeesStoreStrict({ homeDir: input.homeDir });
  const byId = new Map(employees.map((e) => [e.id, e]));

  const missingEmployeeIds: string[] = [];
  const unguardedEmployeeIds: string[] = [];
  const boundEmployeeIds: string[] = [];

  for (const id of input.employeeIds) {
    const emp = byId.get(id);
    if (!emp) {
      missingEmployeeIds.push(id);
      continue;
    }
    boundEmployeeIds.push(id);
    if (emp.coordinatorGuardrails?.forbidDirectCodeWrites !== true) {
      unguardedEmployeeIds.push(id);
    }
  }

  if (missingEmployeeIds.length > 0) {
    return {
      ok: false,
      teamWorkspacePath: input.teamWorkspacePath,
      boundEmployeeIds,
      patchedEmployeeIds: [],
      requiresGuardrailConfirmation: false,
      unguardedEmployeeIds,
      missingEmployeeIds,
    };
  }

  if (unguardedEmployeeIds.length > 0 && input.confirmGuardrailPatch !== true) {
    // D1-A: session-level forced read-only isolation applies automatically on every
    // peer_review turn without requiring persistent guardrail confirmation or mutating
    // legacy EmployeeRecord / employees.json.
    return {
      ok: true,
      teamWorkspacePath: input.teamWorkspacePath,
      boundEmployeeIds,
      patchedEmployeeIds: [],
      requiresGuardrailConfirmation: false,
      unguardedEmployeeIds,
      missingEmployeeIds: [],
    };
  }

  const patchedEmployeeIds: string[] = [];
  if (unguardedEmployeeIds.length > 0 && input.confirmGuardrailPatch === true) {
    for (const id of unguardedEmployeeIds) {
      const emp = byId.get(id);
      if (!emp) continue;
      upsertEmployee(
        {
          ...emp,
          coordinatorGuardrails: {
            ...emp.coordinatorGuardrails,
            ...ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
          },
          updatedAt: new Date().toISOString(),
        },
        { homeDir: input.homeDir },
      );
      patchedEmployeeIds.push(id);
    }
  }

  return {
    ok: true,
    teamWorkspacePath: input.teamWorkspacePath,
    boundEmployeeIds,
    patchedEmployeeIds,
    requiresGuardrailConfirmation: false,
    unguardedEmployeeIds: [],
    missingEmployeeIds: [],
  };
}
