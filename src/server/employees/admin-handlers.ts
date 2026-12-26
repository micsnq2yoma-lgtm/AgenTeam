import {
  isEmployeeTier,
  normalizeCoordinatorGuardrails,
  type CoordinatorGuardrails,
  type EmployeeTier,
} from '../../shared/types/employee';
import {
  analyzeTeamHierarchy,
  buildFoldedFrontlinePoolSummary,
  defaultInspectSessionHealth,
  readHierarchyLedger,
  type SessionLiveHealth,
} from './hierarchy-policy';
import { applyAdvisoryTeamMemberDefaults } from '../peer-review/team-binding';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import {
  CODEX_SUBSCRIPTION_PROVIDER_ID,
  isProjectArchived,
  isProjectVisibleToUser,
  type WorkspaceTemplateSource,
} from '../../shared/config-types';
import { buildProactiveAgentTogglePatch } from '../../shared/proactiveAgentPolicy';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
  defaultProviderIdForExecutor,
  executionTargetFromLegacyMetadata,
  executorKindFromLegacyRuntime,
  isExecutorKind,
  legacyRuntimeForExecutor,
  runtimeSourceForExecutor,
  type ExecutionTarget,
} from '../../shared/executionTarget';
import { normalizeAntigravityReasoningEffort } from '../../shared/antigravityModels';
import { isCanonicalPermissionMode } from '../../shared/canonicalPermission';
import {
  isSdkEffortLevel,
  normalizeReasoningEffort,
  OPENAI_EFFORT_LEVELS,
} from '../../shared/reasoningEffort';
import type { AgentConfig } from '../../shared/types/agent';
import { resolveInheritedAgentPermissionMode } from '../../shared/runtimeBirthFields';
import {
  coerceModelForRuntime,
  isRuntimePermissionMode,
  VALID_RUNTIMES,
  type RuntimeSource,
  type RuntimeType,
} from '../../shared/types/runtime';
import { handleAdminInbox } from '../inbox/admin-handler';
import {
  deriveSessionRuntimeIdentity,
  findForbiddenSessionOverrideField,
  parseSessionOverrideFields,
  resolveRuntimeSessionOverrides,
} from '../inbox/session-overrides';
import { handleAdminSessionStart } from '../inbox/start-admin-handler';
import { resolveEmployeePersona } from '../runtimes/workspace-instructions';
import { deleteSession, saveSessionMetadata, updateSessionMetadata } from '../SessionStore';
import type { SessionMetadata } from '../types/session';
import {
  agentWorkspaceIdentityFailure,
  registerWorkspaceAgent,
  resolvePersistedAgentWorkspaceRegistry,
  validateWorkspaceForRegistration,
} from '../utils/agent-workspace-identity';
import {
  atomicModifyConfig,
  atomicModifyProjects,
  loadConfig,
  resolveProviderEnv,
  resolveSessionBirthPermissionPolicy,
} from '../utils/admin-config';
import { isManagedCodexProviderReady } from '../utils/managed-codex-readiness';
import { createMaterializedSessionMetadata } from '../utils/session-materialization';
import {
  assertUniqueEmployeeNameInTeam,
  createEmployeeId,
  DuplicateEmployeeNameError,
  EmployeesStoreReadError,
  EmployeeStoreWriteError,
  getEmployeeById,
  healShadowEmployeeConflictsForEmployee,
  isEmployeeDeleted,
  isSafeEmployeeIdentifier,
  isSessionDeleted,
  listEmployees,
  readEmployeesStoreStrictWithSnapshot,
  removeAutoPromotedPlaceholderForSession,
  removeEmployee,
  removeEmployeeById,
  removeEmployeeIdentityFile,
  renameEmployee,
  resolveAgenTeamHomeDir,
  updateEmployeeDefaultsInStore,
  upsertEmployee,
  writeEmployeeIdentityFile,
  type EmployeeRecord,
  type EmployeeStoreOptions,
} from './employee-store';

import { currentEmployee, persistReset, readResetRoster, readResetSession, type ResetDependencies } from './reset-persistence';
import {
  buildEmployeeRepairCommand,
  inferUnambiguousExternalProviderId,
  readActualSessionReasoningEffortFromDisk,
  ResetTargetResolutionError,
  resolveResetTarget,
  splitKnownCompositeModel,
} from './reset-target';

export interface EmployeeAdminResult extends Record<string, unknown> {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

export interface TeamAdminDeps extends EmployeeStoreOptions {
  handleAgentList: (payload: { lifecycle?: string; network?: string }) => Promise<EmployeeAdminResult>;
  handleAgentShow: (payload: { agentId?: string }) => Promise<EmployeeAdminResult>;
}

export interface EmployeeAdminDeps extends ResetDependencies {
  callerSessionId: string;
  sourceKind: 'internal-session' | 'external-cli';
  resolveRegistry?: typeof resolvePersistedAgentWorkspaceRegistry;
  /** Optional seam for authoritative caller-session -> teamAgentId lookup (pending 02). */
  resolveCallerTeamId?: (callerSessionId: string) => string | undefined;
  startSession?: typeof handleAdminSessionStart;
  sendInbox?: typeof handleAdminInbox;
  deleteSession?: typeof deleteSession;
}

function buildEmployeeDefaultTarget(params: {
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId?: string;
  model?: string;
  reasoningEffort?: string;
}): ExecutionTarget {
  return executionTargetFromLegacyMetadata({
    runtime: params.runtime,
    runtimeSource: params.runtimeSource,
    providerId: params.providerId,
    model: params.model,
    reasoningEffort: params.reasoningEffort,
  });
}

export async function handleTeamList(
  payload: { lifecycle?: string; network?: string } = {},
  deps: TeamAdminDeps,
): Promise<EmployeeAdminResult> {
  const result = await deps.handleAgentList(payload);
  if (!result.success || !Array.isArray(result.data)) {
    return result;
  }
  const allEmployees = listEmployees(undefined, { homeDir: deps.homeDir });
  const countByTeam = new Map<string, number>();
  for (const emp of allEmployees) {
    countByTeam.set(emp.teamAgentId, (countByTeam.get(emp.teamAgentId) ?? 0) + 1);
  }
  const teams = (result.data as Array<Record<string, unknown>>).map((item) => {
    const agentId = typeof item.agentId === 'string' ? item.agentId : String(item.selector ?? '');
    return {
      ...item,
      teamId: agentId,
      agentId,
      employeeCount: countByTeam.get(agentId) ?? 0,
    };
  });
  return {
    ...result,
    data: teams,
    teams,
  };
}

export interface TeamCreatePayload {
  name?: unknown;
  workspacePath?: unknown;
  icon?: unknown;
  permissionMode?: unknown;
  templateSource?: unknown;
}

export interface TeamCreateDeps extends EmployeeStoreOptions {
  registerWorkspace?: typeof registerWorkspaceAgent;
  modifyConfig?: typeof atomicModifyConfig;
  modifyProjects?: typeof atomicModifyProjects;
}

const VALID_TEAM_TEMPLATE_SOURCES = new Set<WorkspaceTemplateSource>([
  'builtin',
  'user',
  'imported-team-bundle',
]);

function sanitizeTeamDirName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/[<>:"/\\|?*]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 64) || `team-${randomUUID().slice(0, 8)}`;
}

function resolveDefaultTeamWorkspacePath(name: string, homeDir?: string): string {
  const baseDir = join(resolveAgenTeamHomeDir(homeDir), 'projects');
  const baseName = sanitizeTeamDirName(name);
  let candidate = join(baseDir, baseName);
  let suffix = 2;
  while (existsSync(candidate)) {
    candidate = join(baseDir, `${baseName}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

/**
 * Create a Team workspace & AgentConfig via CLI (`agenteam team create`),
 * explicitly recording `templateSource` (without a built-in `templateId` when
 * non-builtin), applying explicit `permissionMode`, and enabling proactive
 * `heartbeat`, `memoryAutoUpdate`, and `memoryEvolution` by default for newly
 * created teams. Re-registering an existing workspace never flips its explicit
 * master/child switches.
 */
export async function handleTeamCreate(
  payload: TeamCreatePayload,
  deps?: TeamCreateDeps,
): Promise<EmployeeAdminResult> {
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!name) {
    return {
      success: false,
      code: 'NAME_REQUIRED',
      error: 'team create requires --name <name>.',
    };
  }

  const rawWorkspacePath =
    typeof payload.workspacePath === 'string' ? payload.workspacePath.trim() : '';
  if (rawWorkspacePath && !isAbsolute(rawWorkspacePath)) {
    return {
      success: false,
      code: 'WORKSPACE_PATH_INVALID',
      error: '--workspace-path must be an absolute path.',
    };
  }

  const rawTemplateSource =
    typeof payload.templateSource === 'string' ? payload.templateSource.trim() : '';
  const templateSource: WorkspaceTemplateSource = rawTemplateSource
    ? (VALID_TEAM_TEMPLATE_SOURCES.has(rawTemplateSource as WorkspaceTemplateSource)
        ? (rawTemplateSource as WorkspaceTemplateSource)
        : ('' as WorkspaceTemplateSource))
    : 'imported-team-bundle';
  if (!templateSource) {
    return {
      success: false,
      code: 'TEMPLATE_SOURCE_INVALID',
      error: `Invalid --template-source '${rawTemplateSource}'. Allowed: builtin, user, imported-team-bundle.`,
    };
  }

  const icon = typeof payload.icon === 'string' && payload.icon.trim()
    ? payload.icon.trim()
    : undefined;
  const permissionMode = typeof payload.permissionMode === 'string' && payload.permissionMode.trim()
    ? payload.permissionMode.trim()
    : undefined;

  const dataDir = resolveAgenTeamHomeDir(deps?.homeDir);
  const candidateWorkspacePath = rawWorkspacePath
    ? resolve(rawWorkspacePath)
    : resolveDefaultTeamWorkspacePath(name, deps?.homeDir);

  // Validate workspace path safety BEFORE creating any directory so unsafe paths never leave orphan dirs.
  let targetWorkspacePath: string;
  try {
    targetWorkspacePath = validateWorkspaceForRegistration(candidateWorkspacePath, {
      requireExisting: false,
      dataDir,
    });
  } catch (error) {
    const failure = agentWorkspaceIdentityFailure(error);
    return {
      success: false,
      code: failure.code ?? 'TEAM_CREATE_FAILED',
      error: failure.error,
    };
  }

  const existedBefore = existsSync(targetWorkspacePath);
  let createdDirByUs = false;
  if (!existedBefore) {
    try {
      mkdirSync(targetWorkspacePath, { recursive: true });
      createdDirByUs = true;
    } catch (error) {
      return {
        success: false,
        code: 'TEAM_CREATE_FAILED',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const rollbackCreatedDir = (): void => {
    if (!createdDirByUs) return;
    try {
      rmSync(targetWorkspacePath, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup; never mask the original error.
    }
  };

  let registered: Awaited<ReturnType<typeof registerWorkspaceAgent>>;
  try {
    registered = deps?.registerWorkspace
      ? await deps.registerWorkspace(targetWorkspacePath)
      : await registerWorkspaceAgent(targetWorkspacePath, { dataDir });
  } catch (error) {
    rollbackCreatedDir();
    const failure = agentWorkspaceIdentityFailure(error);
    return {
      success: false,
      code: failure.code ?? 'TEAM_CREATE_FAILED',
      error: failure.error,
    };
  }

  const { agentId, projectId, workspacePath, created } = registered;
  const modifyProjects = deps?.modifyProjects ?? atomicModifyProjects;
  const modifyConfig = deps?.modifyConfig ?? atomicModifyConfig;
  let persistedAgent:
    | {
        heartbeat?: { enabled?: boolean };
        memoryAutoUpdate?: { enabled?: boolean };
        memoryEvolution?: { enabled?: boolean };
      }
    | undefined;

  try {
    await modifyProjects((projects) =>
      projects.map((project) => {
        if (project.id !== projectId && project.agentId !== agentId) return project;
        const next = {
          ...project,
          name,
          displayName: name,
          templateSource,
          ...(created ? { isAgent: true } : {}),
          ...(icon ? { icon } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        };
        // Imported / user teams must never carry a built-in templateId.
        if (templateSource !== 'builtin') {
          delete next.templateId;
        }
        return next;
      }),
    );

    await modifyConfig((config) => {
      const agents = Array.isArray(config.agents) ? config.agents : [];
      const nextAgents = agents.map((agent) => {
        if (agent.id !== agentId) return agent;
        const updated = {
          ...agent,
          ...(created ? buildProactiveAgentTogglePatch(agent, true) : {}),
          name,
          ...(icon ? { icon } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        };
        persistedAgent = updated;
        return updated;
      });
      return { ...config, agents: nextAgents };
    });
  } catch (error) {
    rollbackCreatedDir();
    const failure = agentWorkspaceIdentityFailure(error);
    return {
      success: false,
      code: failure.code ?? 'TEAM_CREATE_FAILED',
      error: failure.error,
    };
  }

  const heartbeatEnabled = persistedAgent?.heartbeat?.enabled === true;
  const memoryAutoUpdateEnabled = persistedAgent?.memoryAutoUpdate?.enabled === true;
  const memoryEvolutionEnabled = persistedAgent?.memoryEvolution?.enabled === true;
  const data = {
    ok: true,
    teamId: agentId,
    agentId,
    projectId,
    workspacePath,
    name,
    templateSource,
    ...(icon ? { icon } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    heartbeatEnabled,
    memoryAutoUpdateEnabled,
    memoryEvolutionEnabled,
  };
  return {
    success: true,
    ok: true,
    teamId: agentId,
    agentId,
    projectId,
    workspacePath,
    name,
    templateSource,
    ...(icon ? { icon } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    data,
  };
}

export async function handleTeamShow(
  payload: { teamId?: string; agentId?: string } = {},
  deps: TeamAdminDeps,
): Promise<EmployeeAdminResult> {
  const teamId = (payload.teamId ?? payload.agentId ?? '').trim();
  if (!teamId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'team show requires <teamId>.',
    };
  }
  const result = await deps.handleAgentShow({ agentId: teamId });
  if (!result.success || !result.data || typeof result.data !== 'object') {
    return result;
  }
  const agentData = result.data as Record<string, unknown>;
  const resolvedId = typeof agentData.agentId === 'string' ? agentData.agentId : teamId;
  const employees = listEmployees({ teamAgentId: resolvedId }, { homeDir: deps.homeDir });
  const enriched = {
    ...agentData,
    teamId: resolvedId,
    agentId: resolvedId,
    employees,
  };
  return {
    ...result,
    data: enriched,
    team: enriched,
  };
}

export function handleEmployeeList(
  payload: {
    teamId?: string;
    teamAgentId?: string;
    all?: boolean;
    fields?: string[];
    limit?: number;
  } = {},
  options?: EmployeeStoreOptions & {
    callerSessionId?: string;
    sourceKind?: InboxSourceKind;
    getSessionState?: (sessionId: string, employee: EmployeeRecord) => SessionLiveHealth;
  },
): EmployeeAdminResult {
  const explicitTeamId = (payload.teamId ?? payload.teamAgentId ?? '').trim() || undefined;
  const includeAll = payload.all === true;
  const wantsArchivedIds =
    includeAll
    || (Array.isArray(payload.fields) && payload.fields.includes('archivedSessionIds'));

  // Default same-team scoping & frontline folding ONLY for internal team callers
  // when neither `--all` nor an explicit `--team` is passed.
  if (
    !includeAll
    && !explicitTeamId
    && options?.sourceKind === 'internal-session'
    && options.callerSessionId
  ) {
    try {
      const allEmployees = listEmployees({}, options);
      const callerEmp = allEmployees.find((e) => e.activeSessionId === options.callerSessionId);
      if (callerEmp?.teamAgentId) {
        const teamEmployees = allEmployees.filter((e) => e.teamAgentId === callerEmp.teamAgentId);
        const ledger = readHierarchyLedger(options);
        const { isHierarchical, tiers, leads, coordinators, executors } = analyzeTeamHierarchy(
          teamEmployees,
          ledger,
        );
        const inspectHealth = (emp: EmployeeRecord): SessionLiveHealth =>
          options.getSessionState
            ? options.getSessionState(emp.activeSessionId, emp)
            : defaultInspectSessionHealth(emp.activeSessionId, emp, options);
        const projectRow = (emp: EmployeeRecord): Record<string, unknown> => {
          const base: Record<string, unknown> = { ...emp };
          if (!wantsArchivedIds) {
            delete base.archivedSessionIds;
          }
          return {
            ...base,
            tier: tiers.get(emp.id) ?? 'executor',
            state: inspectHealth(emp),
          };
        };

        if (isHierarchical && !payload.limit && !payload.fields?.length) {
          const visible = [...leads, ...coordinators].map(projectRow);
          const foldedPool = buildFoldedFrontlinePoolSummary(executors, inspectHealth);
          return {
            success: true,
            teamId: callerEmp.teamAgentId,
            data: visible,
            employees: visible,
            foldedPool,
          };
        }

        const scoped = teamEmployees.map(projectRow);
        return {
          success: true,
          teamId: callerEmp.teamAgentId,
          data: scoped,
          employees: scoped,
        };
      }
    } catch (err) {
      console.warn(
        '[employee/list] fail-open to full list on hierarchy scope error:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  const employees = listEmployees({ teamAgentId: explicitTeamId }, options);
  return {
    success: true,
    data: employees,
    employees,
  };
}

export async function handleEmployeeShow(
  payload: { employeeId?: string; id?: string } = {},
  deps?: { homeDir?: string; resolveRegistry?: typeof resolvePersistedAgentWorkspaceRegistry },
): Promise<EmployeeAdminResult> {
  const employeeId = (payload.employeeId ?? payload.id ?? '').trim();
  if (!employeeId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee show requires <employeeId>.',
    };
  }
  if (isEmployeeDeleted(employeeId, { homeDir: deps?.homeDir })) {
    return {
      success: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${employeeId}' has been deleted.`,
    };
  }
  const employee = getEmployeeById(employeeId, { homeDir: deps?.homeDir });
  if (!employee) {
    return {
      success: false,
      code: 'employee_not_found',
      error: `Employee '${employeeId}' not found.`,
    };
  }
  let workspacePath: string | undefined;
  try {
    const registry = await (deps?.resolveRegistry ?? resolvePersistedAgentWorkspaceRegistry)();
    workspacePath = registry.agentProjections.find(
      (item) => item.agentId === employee.teamAgentId,
    )?.workspacePath;
  } catch {
    workspacePath = undefined;
  }
  const persona = resolveEmployeePersona({
    workspacePath,
    sessionId: employee.activeSessionId,
    employeeId: employee.id,
    homeDir: deps?.homeDir,
  });
  const detail = {
    ...employee,
    teamId: employee.teamAgentId,
    ...(workspacePath ? { workspacePath } : {}),
    persona: persona
      ? {
          present: true,
          source: persona.source,
          ...(persona.sourcePath ? { path: persona.sourcePath } : {}),
          bytes: persona.effectiveBytes,
          truncated: persona.truncated,
        }
      : { present: false },
  };
  return {
    success: true,
    data: detail,
    employee: detail,
  };
}

function validPolicy(raw: unknown): raw is CoordinatorGuardrails {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
    && Object.entries(raw).every(([key, value]) => ['forbidDirectCodeWrites', 'noWaitDispatch'].includes(key) && typeof value === 'boolean');
}

export function handleEmployeeGuardrails(
  payload: { employeeId?: unknown; coordinatorGuardrails?: unknown },
  options?: EmployeeStoreOptions,
): EmployeeAdminResult {
  const policy = payload.coordinatorGuardrails ?? {};
  if (typeof payload.employeeId !== 'string' || !validPolicy(policy)) return { success: false, error: 'Invalid employee guardrails' };
  const employee = getEmployeeById(payload.employeeId, options);
  if (!employee) return { success: false, error: 'Employee not found' };
  if (Object.keys(policy).length) {
    employee.coordinatorGuardrails = normalizeCoordinatorGuardrails({ ...employee.coordinatorGuardrails, ...policy });
    employee.updatedAt = new Date().toISOString();
    upsertEmployee(employee, options);
  }
  return { success: true, data: { employeeId: employee.id, coordinatorGuardrails: employee.coordinatorGuardrails ?? {} } };
}

export interface EmployeeHirePayload extends Record<string, unknown> {
  coordinatorGuardrails?: unknown;
  teamId?: unknown;
  teamAgentId?: unknown;
  name?: unknown;
  roleTitle?: unknown;
  role?: unknown;
  runtime?: unknown;
  providerId?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  permissionMode?: unknown;
  persona?: unknown;
  prompt?: unknown;
  resultMode?: import('../../shared/inboxResultMode').InboxResultMode;
  replyBack?: unknown;
  employeeId?: unknown;
}

export async function handleEmployeeHire(
  payload: EmployeeHirePayload,
  deps: EmployeeAdminDeps,
): Promise<EmployeeAdminResult> {
  const teamId = typeof payload.teamId === 'string' && payload.teamId.trim()
    ? payload.teamId.trim()
    : typeof payload.teamAgentId === 'string' && payload.teamAgentId.trim()
      ? payload.teamAgentId.trim()
      : '';
  const name = typeof payload.name === 'string' ? payload.name.trim() : '';
  const roleTitle =
    typeof payload.roleTitle === 'string' && payload.roleTitle.trim()
      ? payload.roleTitle.trim()
      : typeof payload.role === 'string' && payload.role.trim()
        ? payload.role.trim()
        : undefined;
  const personaText = typeof payload.persona === 'string' ? payload.persona.trim() : '';
  const promptText = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
  if (payload.coordinatorGuardrails !== undefined && !validPolicy(payload.coordinatorGuardrails)) {
    return { success: false, error: 'Invalid employee guardrails' };
  }
  const coordinatorGuardrails = normalizeCoordinatorGuardrails(payload.coordinatorGuardrails);
  // hire --prompt starts execution before publishing the roster entry.
  if (promptText && coordinatorGuardrails) {
    return { success: false, error: 'Hire with guardrails first, then use agenteam employee send --no-wait.' };
  }

  if (!teamId) {
    return {
      success: false,
      code: 'TEAM_REQUIRED',
      error: 'employee hire requires --team <teamId>.',
    };
  }
  if (!name) {
    return {
      success: false,
      code: 'NAME_REQUIRED',
      error: 'employee hire requires --name <name>.',
    };
  }

  const forbidden = findForbiddenSessionOverrideField(payload);
  if (forbidden) {
    return {
      success: false,
      code: 'target_config_override_forbidden',
      error: `employee hire does not accept caller override '${forbidden}'.`,
    };
  }

  const parsedOverrides = parseSessionOverrideFields({
    title: name,
    ...(payload.runtime !== undefined ? { runtime: payload.runtime } : {}),
    ...(payload.providerId !== undefined ? { providerId: payload.providerId } : {}),
    ...(payload.model !== undefined ? { model: payload.model } : {}),
    ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort } : {}),
    ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
    ...(payload.employeeId !== undefined ? { employeeId: payload.employeeId } : {}),
  });
  if (!parsedOverrides.ok) {
    return {
      success: false,
      code: parsedOverrides.code,
      error: parsedOverrides.message,
    };
  }

  const employeeId = parsedOverrides.overrides.employeeId ?? createEmployeeId();
  if (!isSafeEmployeeIdentifier(employeeId)) {
    return {
      success: false,
      code: 'invalid_employee_id',
      error: `Invalid employeeId '${employeeId}'.`,
    };
  }

  // Handle optional ISS-045 Wave 2 `--tier <coordinator|executor>` metadata update
  // (decoupled from forbidDirectCodeWrites). Supports tier-only updates cleanly.
  const rawTier = payload.tier;
  if (rawTier !== undefined) {
    if (rawTier !== 'coordinator' && rawTier !== 'executor' && !isEmployeeTier(rawTier)) {
      return {
        success: false,
        code: 'ARGUMENT_INVALID',
        error: 'employee update --tier must be coordinator or executor.',
      };
    }
    const hasOtherUpdates = [
      'runtime',
      'providerId',
      'model',
      'reasoningEffort',
      'permissionMode',
    ].some((k) => payload[k] !== undefined);
    if (!hasOtherUpdates) {
      const existing = readEmployeeStore({ homeDir: deps.homeDir, readOnly: true }).employees.find(
        (e) => e.id === employeeId,
      );
      if (!existing) {
        return {
          success: false,
          code: 'employee_not_found',
          error: `Employee '${employeeId}' not found.`,
        };
      }
      const updated: EmployeeRecord = {
        ...existing,
        tier: rawTier as EmployeeTier,
        updatedAt: new Date().toISOString(),
      };
      upsertEmployee(updated, { homeDir: deps.homeDir });
      return {
        success: true,
        employeeId: updated.id,
        employee: updated,
      };
    }
  }
  if (getEmployeeById(employeeId, { homeDir: deps.homeDir })) {
    return {
      success: false,
      code: 'employee_already_exists',
      error: `Employee '${employeeId}' already exists.`,
    };
  }
  try {
    assertUniqueEmployeeNameInTeam(teamId, name, undefined, { homeDir: deps.homeDir });
  } catch (error) {
    if (error instanceof DuplicateEmployeeNameError) {
      return {
        success: false,
        code: error.code,
        error: error.message,
      };
    }
    throw error;
  }

  let registry: Awaited<ReturnType<typeof resolvePersistedAgentWorkspaceRegistry>>;
  try {
    registry = await (deps.resolveRegistry ?? resolvePersistedAgentWorkspaceRegistry)();
  } catch (error) {
    const failure = agentWorkspaceIdentityFailure(error);
    return {
      success: false,
      code: failure.code ?? 'agent_identity_conflict',
      error: failure.error,
    };
  }

  const identity = registry.agentProjections.find((item) => item.agentId === teamId);
  if (!identity || (identity.project && !isProjectVisibleToUser(identity.project))) {
    return {
      success: false,
      code: 'team_not_found',
      error: `Team '${teamId}' not found.`,
    };
  }
  if (identity.project && isProjectArchived(identity.project)) {
    return {
      success: false,
      code: 'team_archived',
      error: `Team '${teamId}' belongs to an archived workspace.`,
    };
  }

  const config = registry.config ?? loadConfig();
  const agent = identity.agent as unknown as AgentConfig;
  const baseRuntime: RuntimeType = (agent.runtime ?? 'builtin') as RuntimeType;
  const baseIdentity = deriveSessionRuntimeIdentity({
    runtime: baseRuntime,
    runtimeSource: agent.runtimeConfig?.source,
    providerId: agent.providerId,
  });
  // Inherited permission must be expressed in the *source* runtime's native
  // vocabulary; the shared resolver performs the cross-runtime translation
  // when an explicit runtime override changes the target.
  const inheritedPermissionMode = resolveInheritedAgentPermissionMode(
    agent,
    baseIdentity.runtime,
    { defaultPermissionMode: config.defaultPermissionMode },
  );
  const protocolProviderId = parsedOverrides.overrides.providerId
    ?? (baseIdentity.runtime === 'builtin' ? agent.providerId : undefined);
  const protocolEnv = protocolProviderId
    ? resolveProviderEnv(protocolProviderId, config as Parameters<typeof resolveProviderEnv>[1])
    : undefined;
  const resolvedOverrides = resolveRuntimeSessionOverrides({
    runtime: baseRuntime,
    currentRuntimeSource: agent.runtimeConfig?.source,
    currentModel: baseIdentity.runtime === 'builtin'
      ? agent.model
      : (agent.runtimeConfig?.model ?? agent.model),
    currentReasoningEffort: baseIdentity.runtime === 'builtin'
      ? agent.reasoningEffort
      : (agent.runtimeConfig?.reasoningEffort ?? agent.reasoningEffort),
    currentPermissionMode: inheritedPermissionMode,
    providerId: agent.providerId,
    providerApiProtocol: protocolEnv
      ? (protocolEnv.apiProtocol === 'openai' ? 'openai' : 'anthropic')
      : undefined,
    runtimeOverride: parsedOverrides.overrides.runtime,
    providerIdOverride: parsedOverrides.overrides.providerId,
    modelOverride: parsedOverrides.overrides.model,
    reasoningEffortOverride: parsedOverrides.overrides.reasoningEffort,
    permissionModeOverride: parsedOverrides.overrides.permissionMode,
  });
  if (!resolvedOverrides.ok) {
    return {
      success: false,
      code: resolvedOverrides.code,
      error: resolvedOverrides.message,
    };
  }

  const effectiveRuntime = resolvedOverrides.resolved.runtime;
  const effectiveRuntimeSource: RuntimeSource | undefined =
    resolvedOverrides.resolved.runtimeSource;

  const advisoryDefaults = applyAdvisoryTeamMemberDefaults(
    {
      runtime: effectiveRuntime,
      permissionMode: resolvedOverrides.resolved.permissionMode,
      coordinatorGuardrails,
    },
    identity.project?.templateId,
  );
  const effectiveCoordinatorGuardrails: CoordinatorGuardrails | undefined =
    advisoryDefaults.coordinatorGuardrails;
  const effectivePermissionMode = advisoryDefaults.permissionMode;

  let personaPath: string | undefined;
  if (personaText) {
    try {
      personaPath = writeEmployeeIdentityFile(identity.workspacePath, employeeId, personaText);
    } catch (error) {
      return {
        success: false,
        code: 'persona_write_failed',
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  const defaultTarget = buildEmployeeDefaultTarget({
    runtime: effectiveRuntime,
    runtimeSource: effectiveRuntimeSource,
    providerId: resolvedOverrides.resolved.providerId,
    model: resolvedOverrides.resolved.model,
    reasoningEffort: resolvedOverrides.resolved.reasoningEffort,
  });

  const nowIso = new Date().toISOString();
  const rawTier = (payload as Record<string, unknown>).tier;
  let explicitTier: EmployeeTier | undefined;
  if (rawTier !== undefined) {
    if (rawTier !== 'coordinator' && rawTier !== 'executor') {
      return {
        success: false,
        code: 'ARGUMENT_INVALID',
        error: 'employee hire --tier must be coordinator or executor.',
      };
    }
    explicitTier = rawTier;
  }

  const buildEmployeeRecord = (sessionId: string): EmployeeRecord => ({
    id: employeeId,
    teamAgentId: teamId,
    name,
    ...(roleTitle ? { roleTitle } : {}),
    ...(explicitTier ? { tier: explicitTier } : {}),
    defaultTarget,
    ...(effectiveCoordinatorGuardrails ? { coordinatorGuardrails: effectiveCoordinatorGuardrails } : {}),
    ...(effectivePermissionMode
      ? { permissionMode: effectivePermissionMode }
      : {}),
    activeSessionId: sessionId,
    archivedSessionIds: [],
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  const cleanupWrittenPersona = () => {
    if (personaPath) {
      removeEmployeeIdentityFile(identity.workspacePath, employeeId);
    }
  };
  const cleanupAutoPromotedPlaceholder = (sessionId?: string) => {
    if (!sessionId) return;
    try {
      removeAutoPromotedPlaceholderForSession(teamId, sessionId, { homeDir: deps.homeDir });
    } catch {
      // Best-effort rollback; preserve original error.
    }
  };

  let activeSessionId: string;
  let employee: EmployeeRecord;
  let startReceipt: Record<string, unknown> | undefined;

  if (promptText) {
    const startFn = deps.startSession ?? handleAdminSessionStart;
    let started: Awaited<ReturnType<typeof handleAdminSessionStart>>;
    try {
      started = await startFn(
        deps.callerSessionId,
        {
          agentId: teamId,
          prompt: promptText,
          ...(payload.resultMode ? { resultMode: payload.resultMode } : {}),
          replyBack: deps.sourceKind === 'external-cli' ? false : payload.replyBack !== false,
          title: name,
          runtime: effectiveRuntime,
          ...(resolvedOverrides.resolved.providerId ? { providerId: resolvedOverrides.resolved.providerId } : {}),
          ...(resolvedOverrides.resolved.model ? { model: resolvedOverrides.resolved.model } : {}),
          ...(resolvedOverrides.resolved.reasoningEffort
            ? { reasoningEffort: resolvedOverrides.resolved.reasoningEffort }
            : {}),
          ...(effectivePermissionMode
            ? { permissionMode: effectivePermissionMode }
            : {}),
          employeeId,
        },
        deps.sourceKind,
      );
    } catch (error) {
      cleanupWrittenPersona();
      throw error;
    }
    if (started.status < 200 || started.status >= 300 || !started.response.sessionId) {
      cleanupAutoPromotedPlaceholder(started.response.sessionId);
      cleanupWrittenPersona();
      return {
        success: false,
        code: started.response.error?.code ?? 'employee_start_failed',
        error: started.response.error?.message ?? 'Failed to start initial session for employee.',
        ...(started.response.sessionId ? { sessionId: started.response.sessionId } : {}),
      };
    }
    activeSessionId = started.response.sessionId;
    startReceipt = started.response;
    employee = buildEmployeeRecord(activeSessionId);
    try {
      upsertEmployee(employee, { homeDir: deps.homeDir });
    } catch (error) {
      cleanupAutoPromotedPlaceholder(activeSessionId);
      cleanupWrittenPersona();
      if (error instanceof DuplicateEmployeeNameError) {
        return {
          success: false,
          code: error.code,
          error: error.message,
        };
      }
      throw error;
    }
  } else {
    activeSessionId = randomUUID();
    const metadata = createMaterializedSessionMetadata({
      agentDir: identity.workspacePath,
      sessionId: activeSessionId,
      scenario: 'desktop',
      agent,
      runtimeOverride: effectiveRuntime,
      runtimeSourceOverride: effectiveRuntimeSource,
      managedCodexProviderReady: isManagedCodexProviderReady(config),
      permissionPolicy: resolveSessionBirthPermissionPolicy(
        identity.workspacePath,
        config,
        identity.project,
      ),
      title: name,
      titleSource: 'user',
    });
    metadata.employeeId = employeeId;
    metadata.activeTarget = defaultTarget;
    if (resolvedOverrides.resolved.providerId !== undefined) {
      metadata.providerId = resolvedOverrides.resolved.providerId;
    } else if (effectiveRuntime !== 'builtin') {
      delete metadata.providerId;
    }
    if (resolvedOverrides.resolved.model !== undefined) {
      metadata.model = resolvedOverrides.resolved.model;
    }
    if (resolvedOverrides.resolved.reasoningEffort !== undefined) {
      metadata.reasoningEffort = resolvedOverrides.resolved.reasoningEffort;
    }
    if (effectivePermissionMode !== undefined) {
      metadata.permissionMode = effectivePermissionMode;
    }
    if (resolvedOverrides.resolved.providerRoute !== undefined) {
      metadata.providerRoute = resolvedOverrides.resolved.providerRoute;
    }
    if (resolvedOverrides.resolved.providerExecutionIdentity !== undefined) {
      metadata.providerExecutionIdentity = resolvedOverrides.resolved.providerExecutionIdentity;
    }
    employee = buildEmployeeRecord(activeSessionId);
    try {
      upsertEmployee(employee, { homeDir: deps.homeDir });
    } catch (error) {
      cleanupWrittenPersona();
      if (error instanceof DuplicateEmployeeNameError) {
        return {
          success: false,
          code: error.code,
          error: error.message,
        };
      }
      throw error;
    }
    try {
      await (deps.saveMetadata ?? saveSessionMetadata)(metadata);
    } catch (error) {
      try {
        removeEmployeeById(employeeId, { homeDir: deps.homeDir });
      } catch {
        // Best-effort rollback; preserve original error.
      }
      cleanupWrittenPersona();
      throw error;
    }
  }

  return {
    success: true,
    employee,
    data: employee,
    sessionId: activeSessionId,
    ...(personaPath ? { personaPath } : {}),
    ...(startReceipt?.messageId ? { messageId: startReceipt.messageId } : {}),
    ...(startReceipt?.accepted !== undefined ? { accepted: startReceipt.accepted } : {}),
    ...(startReceipt?.asynchronous !== undefined ? { asynchronous: startReceipt.asynchronous } : {}),
    ...(startReceipt?.replyBack !== undefined ? { replyBack: startReceipt.replyBack } : {}),
  };
}

export type ResolveEmployeeActiveTargetResult =
  | {
      ok: true;
      employee: EmployeeRecord;
      activeSessionId: string;
    }
  | {
      ok: false;
      code:
        | 'ARGUMENT_REQUIRED'
        | 'employee_not_found'
        | 'employee_session_missing'
        | 'SESSION_OWNERSHIP_AMBIGUOUS'
        | 'EMPLOYEE_DELETED'
        | 'SESSION_DELETED';
      error: string;
    };

/**
 * Shared employee active-session resolver reused by `employee send` CLI
 * handler and Agent Meeting dispatch orchestrator.
 */
export function resolveEmployeeActiveTarget(
  rawEmployeeId: string,
  options?: EmployeeStoreOptions,
): ResolveEmployeeActiveTargetResult {
  const employeeId = rawEmployeeId.trim();
  if (!employeeId) {
    return {
      ok: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee send requires <employeeId>.',
    };
  }
  if (isEmployeeDeleted(employeeId, options)) {
    return {
      ok: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${employeeId}' has been deleted and cannot receive messages.`,
    };
  }
  // Resolve and check competing claims on one snapshot without triggering name repair.
  const roster = listEmployees(undefined, { ...options, readOnly: true });
  const employee = roster.find(item => item.id === employeeId);
  if (!employee) {
    return {
      ok: false,
      code: 'employee_not_found',
      error: `Employee '${employeeId}' not found.`,
    };
  }
  const activeSessionId = employee.activeSessionId.trim();
  if (!activeSessionId) {
    return {
      ok: false,
      code: 'employee_session_missing',
      error: `Employee '${employeeId}' has no active session.`,
    };
  }
  if (isSessionDeleted(activeSessionId, options)) {
    return {
      ok: false,
      code: 'SESSION_DELETED',
      error: `Employee '${employeeId}' active session '${activeSessionId}' has been deleted.`,
    };
  }
  if (roster.filter(item => item.activeSessionId === activeSessionId).length > 1) {
    return {
      ok: false,
      code: 'SESSION_OWNERSHIP_AMBIGUOUS',
      error: 'The active session has multiple employees.',
    };
  }
  return {
    ok: true,
    employee,
    activeSessionId,
  };
}

export async function handleEmployeeSend(
  payload: {
    employeeId?: string;
    id?: string;
    prompt?: string;
    replyBack?: boolean;
    resultMode?: import('../../shared/inboxResultMode').InboxResultMode;
    messageId?: string;
    matter?: string;
    matterId?: string;
    owner?: string;
    ownerEmployeeId?: string;
    reassignOwner?: string;
    reassignOwnerEmployeeId?: string;
    direct?: string;
    directReason?: string;
  },
  deps: EmployeeAdminDeps,
): Promise<EmployeeAdminResult> {
  const rawEmployeeId = (payload.employeeId ?? payload.id ?? '').trim();
  const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
  if (!rawEmployeeId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee send requires <employeeId>.',
    };
  }
  if (!prompt.trim()) {
    return {
      success: false,
      code: 'PROMPT_REQUIRED',
      error: 'employee send requires -p/--prompt or --prompt-file.',
    };
  }
  const resolved = resolveEmployeeActiveTarget(rawEmployeeId, { homeDir: deps.homeDir });
  if (!resolved.ok) {
    return {
      success: false,
      code: resolved.code,
      error: resolved.error,
    };
  }
  const { employee, activeSessionId } = resolved;
  const messageId =
    typeof payload.messageId === 'string' && payload.messageId.trim()
      ? payload.messageId.trim()
      : undefined;
  const matterId = (payload.matter ?? payload.matterId ?? '').trim() || undefined;
  const ownerEmployeeId = (payload.owner ?? payload.ownerEmployeeId ?? '').trim() || undefined;
  const reassignOwnerEmployeeId = (payload.reassignOwner ?? payload.reassignOwnerEmployeeId ?? '').trim() || undefined;
  const directReason = (payload.direct ?? payload.directReason ?? '').trim() || undefined;
  const hierarchy =
    matterId || ownerEmployeeId || reassignOwnerEmployeeId || directReason
      ? {
          ...(matterId ? { matterId } : {}),
          ...(ownerEmployeeId ? { ownerEmployeeId } : {}),
          ...(reassignOwnerEmployeeId ? { reassignOwnerEmployeeId } : {}),
          ...(directReason ? { directReason } : {}),
        }
      : undefined;
  const sendFn = deps.sendInbox ?? handleAdminInbox;
  const delivered = await sendFn(
    deps.callerSessionId,
    {
      toSessionId: activeSessionId,
      prompt,
      expectedOwnerEmployeeId: employee.id,
      ...(messageId ? { messageId } : {}),
      ...(payload.resultMode ? { resultMode: payload.resultMode } : {}),
      ...(hierarchy ? { hierarchy } : {}),
      replyBack: deps.sourceKind === 'external-cli' ? false : payload.replyBack !== false,
    },
    deps.sourceKind,
  );
  if (delivered.status < 200 || delivered.status >= 300) {
    const errObj = delivered.response.error as { code?: string; message?: string } | undefined;
    return {
      ...(delivered.response as unknown as Record<string, unknown>),
      success: false,
      employeeId: employee.id,
      sessionId: activeSessionId,
      code: errObj?.code ?? 'delivery_failed',
      error: errObj?.message ?? 'Failed to deliver message to employee.',
    };
  }
  return {
    ...(delivered.response as unknown as Record<string, unknown>),
    success: true,
    employeeId: employee.id,
    teamId: employee.teamAgentId,
    sessionId: activeSessionId,
  };
}

export async function handleEmployeeReset(
  payload: { employeeId?: string; id?: string; teamAgentId?: string; previousSessionId?: string },
  deps: EmployeeAdminDeps,
): Promise<EmployeeAdminResult> {
  const employeeId = (payload.employeeId ?? payload.id ?? '').trim();
  if (!isSafeEmployeeIdentifier(employeeId)) {
    return { success: false, code: 'ARGUMENT_REQUIRED', error: 'employee reset requires <employeeId>.' };
  }
  const options = { homeDir: deps.homeDir };
  try {
    healShadowEmployeeConflictsForEmployee(employeeId, options);
    const initial = readResetRoster(options);
    if (initial.deletedEmployeeIds.includes(employeeId)) {
      return { success: false, code: 'EMPLOYEE_DELETED', error: 'Employee has been deleted.' };
    }
    if (!initial.employees.some(row => row.id === employeeId)) {
      return { success: false, code: 'employee_not_found', error: 'Employee not found.' };
    }
    const expected = currentEmployee(initial, employeeId);
    if (!deps.acquireResetLease) {
      return { success: false, code: 'RESET_GUARD_UNAVAILABLE', error: 'Reset guard unavailable.' };
    }
    const gate = await deps.acquireResetLease(employeeId, options);
    if (!gate.ok) return { ...gate, success: false };
    try {
      const employee = currentEmployee(readResetRoster(options), employeeId);
      const { activeSessionId: previousSessionId, teamAgentId } = employee;
      if (gate.lease.employeeId !== employeeId || gate.lease.previousSessionId !== previousSessionId
        || gate.previousSessionId !== previousSessionId || gate.activeSessionId !== previousSessionId
        || expected.activeSessionId !== previousSessionId || expected.teamAgentId !== teamAgentId
        || (payload.teamAgentId !== undefined && payload.teamAgentId !== teamAgentId)
        || (payload.previousSessionId !== undefined && payload.previousSessionId !== previousSessionId)) {
        return { success: false, code: 'RESET_CONFLICT', error: 'Employee changed during reset.' };
      }
      const registry = await (deps.resolveRegistry ?? resolvePersistedAgentWorkspaceRegistry)();
      const teams = registry.agentProjections.filter(item => item.agentId === teamAgentId);
      const identity = teams[0];
      if (teams.length !== 1 || (identity.project &&
        (!isProjectVisibleToUser(identity.project) || isProjectArchived(identity.project)))) {
        return { success: false, code: 'team_not_found', error: 'Employee team unavailable.' };
      }
      const old = readResetSession(employee, identity.workspacePath, options);
      const target = resolveResetTarget(employee, old, { employeeId, homeDir: deps.homeDir });
      const managed = target.activeTarget.executor === 'managed-codex';
      if (managed && (!registry.config || !isManagedCodexProviderReady(registry.config))) {
        return { success: false, code: 'invalid_provider_id', error: 'Managed Codex is unavailable.' };
      }
      // Project the target BEFORE snapshotting to keep the provider route and
      // runtime binding consistent even when the team uses another provider.
      const metadata = createMaterializedSessionMetadata({
        agentDir: identity.workspacePath,
        sessionId: randomUUID(),
        scenario: 'desktop',
        agent: {
          ...(identity.agent as unknown as AgentConfig),
          runtime: target.runtime, providerId: target.providerId, model: target.model,
        },
        runtimeOverride: target.runtime,
        runtimeSourceOverride: target.runtimeSource,
        managedCodexProviderReady: managed,
        title: employee.name,
        titleSource: 'user',
      });
      Object.assign(metadata, target, { employeeId });
      const updated = await persistReset(employee, metadata, deps);
      const activeSessionId = updated.activeSessionId;
      const event = {
        teamAgentId, employeeId, previousSessionId, activeSessionId,
        eventId: JSON.stringify([teamAgentId, employeeId, previousSessionId, activeSessionId]),
        occurredAt: new Date().toISOString(),
      };
      try {
        await deps.emitReset?.(event);
      } catch {
        console.warn('[employee] Reset committed but notification failed.');
      }
      return { success: true, employee: updated, data: updated, previousSessionId, activeSessionId, event };
    } finally {
      try {
        await gate.lease.release();
      } catch {
        console.warn('[employee] Reset lease release failed.');
      }
    }
  } catch (error) {
    if (error instanceof ResetTargetResolutionError) {
      return {
        success: false,
        code: 'RESET_FAILED',
        error: error.message,
        ...(error.missingFields.length > 0 ? { missingFields: error.missingFields } : {}),
        ...(error.repairCommand ? { repairCommand: error.repairCommand } : {}),
      } as EmployeeAdminResult;
    }
    return {
      success: false, code: 'RESET_FAILED',
      error: error instanceof Error ? error.message : 'Employee reset failed.',
    };
  }
}

export interface EmployeeUpdatePayload extends Record<string, unknown> {
  employeeId?: unknown;
  id?: unknown;
  runtime?: unknown;
  providerId?: unknown;
  model?: unknown;
  reasoningEffort?: unknown;
  permissionMode?: unknown;
}

const EMPLOYEE_UPDATE_ALLOWED_KEYS = new Set([
  'employeeId',
  'id',
  'tier',
  'runtime',
  'providerId',
  'model',
  'reasoningEffort',
  'permissionMode',
]);

// Candidate error codes pending 01/02 freeze (centralized here; shared error
// table is intentionally untouched until the contract freezes them).
const EMPLOYEE_UPDATE_STORE_WRITE_FAILED_CODE = 'employee_store_write_failed';
const EMPLOYEE_UPDATE_EXTERNAL_CLI_FORBIDDEN_CODE = 'external_cli_forbidden';

function classifyEmployeeStoreReadError(
  error: EmployeesStoreReadError,
): 'employee_store_corrupt' | 'employee_store_read_failed' {
  const cause = error.causeError;
  const message = cause instanceof Error ? cause.message : String(cause);
  if (
    cause instanceof SyntaxError
    || message.includes('root must be an object or array')
    || message.includes('employees field must be an array')
  ) {
    return 'employee_store_corrupt';
  }
  return 'employee_store_read_failed';
}

interface ParsedExistingDefaultTarget {
  executor: ExecutionTarget['executor'];
  runtime: RuntimeType;
  runtimeSource?: RuntimeSource;
  providerId: string;
  model?: string;
  reasoningEffort?: string;
}

function inspectExistingDefaultTarget(
  rawTarget: ExecutionTarget | undefined,
):
  | { ok: true; target?: ParsedExistingDefaultTarget }
  | { ok: false; code: 'invalid_default_target'; error: string } {
  if (!rawTarget) {
    return { ok: true, target: undefined };
  }
  const obj = rawTarget as unknown as Record<string, unknown>;
  const rawExecutor = typeof obj.executor === 'string' && obj.executor.trim()
    ? obj.executor.trim()
    : undefined;
  const rawRuntime = typeof obj.runtime === 'string' && obj.runtime.trim()
    ? obj.runtime.trim().toLowerCase()
    : undefined;
  const rawRuntimeSource = typeof obj.runtimeSource === 'string' && obj.runtimeSource.trim()
    ? obj.runtimeSource.trim()
    : undefined;
  const rawModelId = typeof obj.modelId === 'string' && obj.modelId.trim()
    ? obj.modelId.trim()
    : undefined;
  const rawModel = typeof obj.model === 'string' && obj.model.trim()
    ? obj.model.trim()
    : undefined;
  const rawProviderId = typeof obj.providerId === 'string' && obj.providerId.trim()
    ? obj.providerId.trim()
    : undefined;
  const rawReasoningEffort = typeof obj.reasoningEffort === 'string' && obj.reasoningEffort.trim()
    ? obj.reasoningEffort.trim()
    : undefined;

  if (rawExecutor !== undefined && !isExecutorKind(rawExecutor)) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has unsupported executor '${rawExecutor}'.`,
    };
  }
  if (
    rawRuntime !== undefined
    && !VALID_RUNTIMES.includes(rawRuntime as RuntimeType)
  ) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has unsupported runtime '${rawRuntime}'.`,
    };
  }
  if (
    rawRuntimeSource !== undefined
    && rawRuntimeSource !== 'integrated'
    && rawRuntimeSource !== 'system-cli'
    && rawRuntimeSource !== 'managed-provider'
  ) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has unsupported runtimeSource '${rawRuntimeSource}'.`,
    };
  }
  if (rawModelId && rawModel && rawModelId !== rawModel) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has conflicting modelId '${rawModelId}' and model '${rawModel}'.`,
    };
  }
  if (!rawExecutor && !rawRuntime) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: 'Existing defaultTarget is missing both executor and runtime.',
    };
  }

  const derivedExecutor = rawExecutor
    ?? executorKindFromLegacyRuntime({
      runtime: rawRuntime,
      runtimeSource: rawRuntimeSource,
      providerId: rawProviderId,
    });
  const expectedLegacy = legacyRuntimeForExecutor(derivedExecutor);
  if (rawExecutor && rawRuntime && expectedLegacy.runtime !== rawRuntime) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has conflicting executor '${rawExecutor}' and runtime '${rawRuntime}'.`,
    };
  }
  const expectedRuntimeSource = runtimeSourceForExecutor(derivedExecutor);
  if (rawRuntimeSource && rawRuntimeSource !== expectedRuntimeSource) {
    return {
      ok: false,
      code: 'invalid_default_target',
      error: `Existing defaultTarget has conflicting runtimeSource '${rawRuntimeSource}' for executor '${derivedExecutor}'.`,
    };
  }
  if (derivedExecutor === 'claude-sdk') {
    if (
      rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID
      || rawProviderId === ANTIGRAVITY_CLI_PROVIDER_ID
      || rawProviderId === SYSTEM_CODEX_PROVIDER_ID
      || rawProviderId === CLAUDE_CODE_CLI_PROVIDER_ID
    ) {
      return {
        ok: false,
        code: 'invalid_default_target',
        error: `Existing defaultTarget has conflicting providerId '${rawProviderId}' for executor '${derivedExecutor}'.`,
      };
    }
  } else {
    const expectedProviderId = defaultProviderIdForExecutor(derivedExecutor);
    if (rawProviderId && rawProviderId !== expectedProviderId) {
      return {
        ok: false,
        code: 'invalid_default_target',
        error: `Existing defaultTarget has conflicting providerId '${rawProviderId}' for executor '${derivedExecutor}'.`,
      };
    }
  }

  const projected = executionTargetFromLegacyMetadata({
    runtime: expectedLegacy.runtime,
    ...(expectedLegacy.runtimeSource ? { runtimeSource: expectedLegacy.runtimeSource } : {}),
    ...(rawProviderId ? { providerId: rawProviderId } : {}),
    ...((rawModelId ?? rawModel) ? { model: rawModelId ?? rawModel } : {}),
    ...(rawReasoningEffort ? { reasoningEffort: rawReasoningEffort } : {}),
  });
  return {
    ok: true,
    target: {
      executor: projected.executor,
      runtime: expectedLegacy.runtime,
      runtimeSource: projected.runtimeSource,
      providerId: projected.providerId,
      ...(projected.modelId ? { model: projected.modelId } : {}),
      ...(projected.reasoningEffort ? { reasoningEffort: projected.reasoningEffort } : {}),
    },
  };
}

export async function handleEmployeeUpdate(
  payload: EmployeeUpdatePayload,
  deps: EmployeeAdminDeps,
): Promise<EmployeeAdminResult> {
  if (deps.sourceKind === 'external-cli') {
    return {
      success: false,
      code: EMPLOYEE_UPDATE_EXTERNAL_CLI_FORBIDDEN_CODE,
      error: 'employee update is not available to external CLI callers.',
    };
  }
  const forbidden = findForbiddenSessionOverrideField(payload);
  if (forbidden) {
    return {
      success: false,
      code: 'target_config_override_forbidden',
      error: `employee update does not accept caller override '${forbidden}'.`,
    };
  }
  const unexpectedField = Object.keys(payload).find(
    (key) => payload[key] !== undefined && !EMPLOYEE_UPDATE_ALLOWED_KEYS.has(key),
  );
  if (unexpectedField) {
    return {
      success: false,
      code: 'target_config_override_forbidden',
      error: `employee update does not accept field '${unexpectedField}'.`,
    };
  }

  const rawEmployeeId = typeof payload.employeeId === 'string' ? payload.employeeId.trim() : '';
  const rawId = typeof payload.id === 'string' ? payload.id.trim() : '';
  if (
    (payload.employeeId !== undefined && typeof payload.employeeId !== 'string')
    || (payload.id !== undefined && typeof payload.id !== 'string')
  ) {
    return {
      success: false,
      code: 'invalid_employee_id',
      error: 'employeeId must be a non-empty string.',
    };
  }
  if (rawEmployeeId && rawId && rawEmployeeId !== rawId) {
    return {
      success: false,
      code: 'invalid_employee_id',
      error: 'Conflicting employeeId and id values.',
    };
  }
  const employeeId = rawEmployeeId || rawId;
  if (!employeeId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee update requires <employeeId>.',
    };
  }
  if (!isSafeEmployeeIdentifier(employeeId)) {
    return {
      success: false,
      code: 'invalid_employee_id',
      error: `Invalid employeeId '${employeeId}'.`,
    };
  }

  // Handle optional ISS-045 Wave 2 `--tier <coordinator|executor>` metadata update
  // (decoupled from forbidDirectCodeWrites). Supports tier-only updates cleanly.
  const rawTier = payload.tier;
  if (rawTier !== undefined) {
    if (rawTier !== 'coordinator' && rawTier !== 'executor' && !isEmployeeTier(rawTier)) {
      return {
        success: false,
        code: 'ARGUMENT_INVALID',
        error: 'employee update --tier must be coordinator or executor.',
      };
    }
    const hasOtherUpdates = [
      'runtime',
      'providerId',
      'model',
      'reasoningEffort',
      'permissionMode',
    ].some((k) => payload[k] !== undefined);
    if (!hasOtherUpdates) {
      const existing = readEmployeeStore({ homeDir: deps.homeDir, readOnly: true }).employees.find(
        (e) => e.id === employeeId,
      );
      if (!existing) {
        return {
          success: false,
          code: 'employee_not_found',
          error: `Employee '${employeeId}' not found.`,
        };
      }
      const updated: EmployeeRecord = {
        ...existing,
        tier: rawTier as EmployeeTier,
        updatedAt: new Date().toISOString(),
      };
      upsertEmployee(updated, { homeDir: deps.homeDir });
      return {
        success: true,
        employeeId: updated.id,
        employee: updated,
      };
    }
  }

  const parsedOverrides = parseSessionOverrideFields(
    {
      ...(payload.runtime !== undefined ? { runtime: payload.runtime } : {}),
      ...(payload.providerId !== undefined ? { providerId: payload.providerId } : {}),
      ...(payload.model !== undefined ? { model: payload.model } : {}),
      ...(payload.reasoningEffort !== undefined ? { reasoningEffort: payload.reasoningEffort } : {}),
      ...(payload.permissionMode !== undefined ? { permissionMode: payload.permissionMode } : {}),
    },
    { requireAtLeastOne: true },
  );
  if (!parsedOverrides.ok) {
    return {
      success: false,
      code: parsedOverrides.code,
      error: parsedOverrides.message,
    };
  }

  let storeState: ReturnType<typeof readEmployeesStoreStrictWithSnapshot>['state'];
  let initialStoreRaw: string | null;
  try {
    const snapshot = readEmployeesStoreStrictWithSnapshot({ homeDir: deps.homeDir });
    storeState = snapshot.state;
    initialStoreRaw = snapshot.initialRaw;
  } catch (error) {
    return {
      success: false,
      code: error instanceof EmployeesStoreReadError
        ? classifyEmployeeStoreReadError(error)
        : 'employee_store_read_failed',
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (storeState.deletedEmployeeIds.includes(employeeId)) {
    return {
      success: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${employeeId}' has been deleted.`,
    };
  }

  const matches = storeState.employees.filter((item) => item.id === employeeId);
  if (matches.length === 0) {
    return {
      success: false,
      code: 'employee_not_found',
      error: `Employee '${employeeId}' not found.`,
    };
  }
  if (matches.length > 1) {
    return {
      success: false,
      code: 'employee_conflict',
      error: `Duplicate employee records found for '${employeeId}'.`,
    };
  }
  const employee = matches[0]!;

  const activeSessionId = employee.activeSessionId.trim();
  if (!activeSessionId) {
    return {
      success: false,
      code: 'employee_session_missing',
      error: `Employee '${employeeId}' has no active session.`,
    };
  }
  if (storeState.deletedSessionIds.includes(activeSessionId)) {
    return {
      success: false,
      code: 'SESSION_DELETED',
      error: `Employee '${employeeId}' active session '${activeSessionId}' has been deleted.`,
    };
  }
  const duplicateActivePeer = storeState.employees.find(
    (peer) => peer.id !== employee.id && peer.activeSessionId.trim() === activeSessionId,
  );
  if (duplicateActivePeer) {
    return {
      success: false,
      code: 'employee_conflict',
      error: `Active session '${activeSessionId}' is claimed by multiple employees.`,
    };
  }

  // Cross-team guard is fail-closed: if the caller's owning team cannot be
  // determined unambiguously, refuse the update. `resolveCallerTeamId` remains
  // an injected seam pending 02's authoritative session-owner resolver.
  const callerSid = deps.callerSessionId?.trim();
  if (!callerSid) {
    return {
      success: false,
      code: 'cross_team_forbidden',
      error: 'Caller team cannot be determined (missing caller session); refusing employee update.',
    };
  }
  if (storeState.deletedSessionIds.includes(callerSid)) {
    return {
      success: false,
      code: 'cross_team_forbidden',
      error: `Caller session '${callerSid}' has been deleted; refusing employee update.`,
    };
  }
  const callerEmployees = storeState.employees.filter(
    (item) => item.activeSessionId.trim() === callerSid || item.archivedSessionIds.includes(callerSid),
  );
  let callerTeamId: string | undefined;
  if (callerEmployees.length > 0) {
    const callerTeams = new Set(callerEmployees.map((item) => item.teamAgentId));
    if (callerTeams.size > 1) {
      return {
        success: false,
        code: 'cross_team_forbidden',
        error: `Caller session '${callerSid}' maps to multiple teams; refusing employee update.`,
      };
    }
    callerTeamId = callerEmployees[0]!.teamAgentId;
  } else {
    try {
      const resolvedTeamId = deps.resolveCallerTeamId?.(callerSid)?.trim();
      callerTeamId = resolvedTeamId || undefined;
    } catch {
      callerTeamId = undefined;
    }
  }
  if (!callerTeamId) {
    return {
      success: false,
      code: 'cross_team_forbidden',
      error: `Caller team cannot be determined for session '${callerSid}'; refusing employee update.`,
    };
  }
  if (callerTeamId !== employee.teamAgentId) {
    return {
      success: false,
      code: 'cross_team_forbidden',
      error: `Caller team '${callerTeamId}' cannot update employee '${employeeId}' in team '${employee.teamAgentId}'.`,
    };
  }

  let registry: Awaited<ReturnType<typeof resolvePersistedAgentWorkspaceRegistry>>;
  try {
    registry = await (deps.resolveRegistry ?? resolvePersistedAgentWorkspaceRegistry)();
  } catch (error) {
    const failure = agentWorkspaceIdentityFailure(error);
    return {
      success: false,
      code: failure.code ?? 'agent_identity_conflict',
      error: failure.error,
    };
  }

  const identity = registry.agentProjections.find((item) => item.agentId === employee.teamAgentId);
  if (!identity || (identity.project && !isProjectVisibleToUser(identity.project))) {
    return {
      success: false,
      code: 'team_not_found',
      error: `Team '${employee.teamAgentId}' not found for employee '${employeeId}'.`,
    };
  }
  if (identity.project && isProjectArchived(identity.project)) {
    return {
      success: false,
      code: 'team_archived',
      error: `Team '${employee.teamAgentId}' belongs to an archived workspace.`,
    };
  }

  const inspectedTarget = inspectExistingDefaultTarget(employee.defaultTarget);
  if (!inspectedTarget.ok) {
    return {
      success: false,
      code: inspectedTarget.code,
      error: inspectedTarget.error,
    };
  }
  let existingTarget = inspectedTarget.target;
  // ISS-045 Wave 1: allow `employee update` to backfill/create a canonical
  // defaultTarget for legacy employees lacking one, combining explicit caller
  // flags with unambiguous current-session execution records (strictly never
  // guessing builtin provider or reasoningEffort='medium').
  let legacyBackfillPermissionMode: string | undefined;
  if (!existingTarget) {
    let legacySession: Partial<SessionMetadata> = {};
    try {
      legacySession = readResetSession(employee, identity.workspacePath, { homeDir: deps.homeDir });
    } catch {
      legacySession = {};
    }
    const candidateRuntime =
      parsedOverrides.overrides.runtime
      ?? (legacySession.runtime as RuntimeType | undefined);
    const candidateRuntimeSource = legacySession.runtimeSource;
    const candidateProviderId =
      parsedOverrides.overrides.providerId
      ?? legacySession.providerId
      ?? inferUnambiguousExternalProviderId(candidateRuntime, candidateRuntimeSource);
    const rawCandidateModel =
      parsedOverrides.overrides.model
      ?? legacySession.model;
    const composite = splitKnownCompositeModel(rawCandidateModel);
    const explicitSessionEffort =
      typeof legacySession.reasoningEffort === 'string'
      && legacySession.reasoningEffort.trim()
      && legacySession.reasoningEffort.trim().toLowerCase() !== 'default'
        ? legacySession.reasoningEffort.trim()
        : undefined;
    const candidateEffortExplicit = parsedOverrides.overrides.reasoningEffort ?? explicitSessionEffort;
    if (
      composite
      && candidateEffortExplicit
      && candidateEffortExplicit.toLowerCase() !== composite.reasoningEffort.toLowerCase()
    ) {
      return {
        success: false,
        code: 'invalid_reasoning_effort',
        error: `Model '${rawCandidateModel}' conflicts with reasoningEffort '${candidateEffortExplicit}'.`,
      };
    }
    let candidateEffort = candidateEffortExplicit;
    if (!candidateEffort && candidateRuntime) {
      candidateEffort = readActualSessionReasoningEffortFromDisk(
        legacySession.id ?? employee.activeSessionId,
        candidateRuntime,
        deps.homeDir,
      );
    }
    if (!candidateEffort && composite) {
      candidateEffort = composite.reasoningEffort;
    }
    const candidateModel =
      composite && candidateRuntime && coerceModelForRuntime(composite.model, candidateRuntime)
        ? composite.model
        : rawCandidateModel;
    const candidatePermissionMode =
      parsedOverrides.overrides.permissionMode
      ?? employee.permissionMode
      ?? legacySession.permissionMode;

    const missingFields: string[] = [];
    if (!candidateRuntime) missingFields.push('runtime');
    if (!candidateProviderId) missingFields.push('providerId');
    if (!candidateModel) missingFields.push('model');
    if (!candidateEffort || candidateEffort.trim().toLowerCase() === 'default') {
      missingFields.push('reasoningEffort');
    }
    if (!candidatePermissionMode) missingFields.push('permissionMode');

    if (missingFields.length > 0) {
      const repairCommand = buildEmployeeRepairCommand(employeeId, {
        runtime: candidateRuntime,
        providerId: candidateProviderId,
        model: candidateModel,
        reasoningEffort:
          candidateEffort && candidateEffort.trim().toLowerCase() !== 'default'
            ? candidateEffort
            : undefined,
        permissionMode: candidatePermissionMode,
      });
      return {
        success: false,
        code: 'default_target_missing',
        error: `Employee '${employeeId}' has no persisted defaultTarget; missing required fields: ${missingFields.join(', ')}. Repair with: ${repairCommand}`,
        missingFields,
        repairCommand,
      } as EmployeeAdminResult;
    }

    const bootstrapped = executionTargetFromLegacyMetadata({
      runtime: candidateRuntime!,
      runtimeSource: candidateRuntimeSource,
      providerId: candidateProviderId!,
      model: candidateModel!,
      reasoningEffort: candidateEffort!,
    });
    const canonicalProj = legacyRuntimeForExecutor(bootstrapped.executor);
    existingTarget = {
      executor: bootstrapped.executor,
      runtime: canonicalProj.runtime,
      runtimeSource: canonicalProj.runtimeSource,
      providerId: bootstrapped.providerId,
      model: bootstrapped.modelId,
      reasoningEffort: candidateEffort!,
    };
    legacyBackfillPermissionMode = candidatePermissionMode;
  }

  const baseRuntime: RuntimeType = legacyRuntimeForExecutor(existingTarget.executor).runtime;
  const resolvedOverrides = resolveRuntimeSessionOverrides({
    runtime: baseRuntime,
    currentModel: existingTarget.model,
    currentReasoningEffort: existingTarget.reasoningEffort,
    currentPermissionMode: employee.permissionMode,
    providerId: baseRuntime === 'builtin' ? existingTarget.providerId : undefined,
    runtimeOverride: parsedOverrides.overrides.runtime,
    providerIdOverride: parsedOverrides.overrides.providerId,
    modelOverride: parsedOverrides.overrides.model,
    reasoningEffortOverride: parsedOverrides.overrides.reasoningEffort,
    permissionModeOverride: parsedOverrides.overrides.permissionMode,
  });
  if (!resolvedOverrides.ok) {
    return {
      success: false,
      code: resolvedOverrides.code,
      error: resolvedOverrides.message,
    };
  }

  const resolved = resolvedOverrides.resolved;
  const effectiveRuntime = resolved.runtime;
  const explicitReasoningEffort = parsedOverrides.overrides.reasoningEffort;

  // Reject explicit foreign native permission modes instead of silently
  // translating them across runtimes; only canonical names or modes native
  // to the target runtime are accepted for employee defaults.
  const explicitPermissionMode = parsedOverrides.overrides.permissionMode;
  if (
    explicitPermissionMode !== undefined
    && !isCanonicalPermissionMode(explicitPermissionMode)
    && !isRuntimePermissionMode(explicitPermissionMode, effectiveRuntime)
  ) {
    return {
      success: false,
      code: 'invalid_permission_mode',
      error: `Runtime '${effectiveRuntime}' does not support permissionMode '${explicitPermissionMode}'.`,
    };
  }

  // Cross-runtime inheritance without an explicit effort must be validated
  // against the target runtime's vocabulary using the original persisted value
  // (before shared resolver fallback-to-default sanitization). Never silently
  // rewrite or persist an illegal level.
  const nextReasoningEffort = resolved.reasoningEffort;
  const inheritedEffort = normalizeReasoningEffort(existingTarget.reasoningEffort);
  if (
    resolved.runtimeChanged
    && explicitReasoningEffort === undefined
    && inheritedEffort !== undefined
  ) {
    if (effectiveRuntime === 'antigravity') {
      const normalized = normalizeAntigravityReasoningEffort(inheritedEffort);
      if (!normalized) {
        return {
          success: false,
          code: 'invalid_reasoning_effort',
          error: `Inherited reasoningEffort '${inheritedEffort}' is not valid for runtime 'antigravity'; specify --reasoning-effort explicitly.`,
        };
      }
    } else if (effectiveRuntime === 'claude-code') {
      if (!isSdkEffortLevel(inheritedEffort)) {
        return {
          success: false,
          code: 'invalid_reasoning_effort',
          error: `Inherited reasoningEffort '${inheritedEffort}' is not valid for runtime 'claude-code'; specify --reasoning-effort explicitly.`,
        };
      }
    } else if (effectiveRuntime === 'codex') {
      if (!(OPENAI_EFFORT_LEVELS as readonly string[]).includes(inheritedEffort)) {
        return {
          success: false,
          code: 'invalid_reasoning_effort',
          error: `Inherited reasoningEffort '${inheritedEffort}' is not valid for runtime 'codex'; specify --reasoning-effort explicitly.`,
        };
      }
    } else if (!(OPENAI_EFFORT_LEVELS as readonly string[]).includes(inheritedEffort)) {
      return {
        success: false,
        code: 'invalid_reasoning_effort',
        error: `Inherited reasoningEffort '${inheritedEffort}' is not valid for runtime 'builtin'; specify --reasoning-effort explicitly.`,
      };
    }
  }

  // An inherited permissionMode that is illegal for the target runtime must
  // not be silently projected or persisted; require an explicit choice.
  const existingPermissionMode = employee.permissionMode?.trim();
  if (
    resolved.runtimeChanged
    && parsedOverrides.overrides.permissionMode === undefined
    && existingPermissionMode
    && !isRuntimePermissionMode(existingPermissionMode, effectiveRuntime)
  ) {
    return {
      success: false,
      code: 'invalid_permission_mode',
      error: `Existing permissionMode '${existingPermissionMode}' is not valid for runtime '${effectiveRuntime}'; specify --permission-mode explicitly.`,
    };
  }

  const providerOverride = parsedOverrides.overrides.providerId;
  const preserveExistingExecutor = !resolved.runtimeChanged && providerOverride === undefined;
  let nextRuntimeSource: RuntimeSource | undefined;
  let nextProviderId: string | undefined;
  if (preserveExistingExecutor) {
    nextRuntimeSource = existingTarget.runtimeSource;
    nextProviderId = existingTarget.providerId;
  } else if (effectiveRuntime === 'builtin') {
    if (
      providerOverride !== undefined
      && (
        resolved.providerId === undefined
        || providerOverride === CODEX_SUBSCRIPTION_PROVIDER_ID
        || providerOverride === ANTIGRAVITY_CLI_PROVIDER_ID
        || providerOverride === SYSTEM_CODEX_PROVIDER_ID
        || providerOverride === CLAUDE_CODE_CLI_PROVIDER_ID
      )
    ) {
      return {
        success: false,
        code: 'invalid_provider_id',
        error: `providerId '${providerOverride}' is not supported with runtime 'builtin'.`,
      };
    }
    nextRuntimeSource = undefined;
    nextProviderId = resolved.providerId
      ?? (baseRuntime === 'builtin' ? existingTarget.providerId : undefined);
  } else if (effectiveRuntime === 'codex') {
    if (resolved.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
      nextRuntimeSource = 'managed-provider';
      nextProviderId = CODEX_SUBSCRIPTION_PROVIDER_ID;
    } else {
      nextRuntimeSource = 'system-cli';
      nextProviderId = SYSTEM_CODEX_PROVIDER_ID;
    }
  } else if (effectiveRuntime === 'antigravity') {
    nextRuntimeSource = 'system-cli';
    nextProviderId = ANTIGRAVITY_CLI_PROVIDER_ID;
  } else {
    nextRuntimeSource = 'system-cli';
    nextProviderId = CLAUDE_CODE_CLI_PROVIDER_ID;
  }

  const nextDefaultTarget = buildEmployeeDefaultTarget({
    runtime: effectiveRuntime,
    runtimeSource: nextRuntimeSource,
    providerId: nextProviderId,
    model: resolved.model,
    reasoningEffort: nextReasoningEffort,
  });

  // Self-validate the constructed target with the exact same consistency rules
  // as `inspectExistingDefaultTarget` before touching disk so an explicit
  // override can never persist an inconsistent or silently rewritten target.
  const validatedNextTarget = inspectExistingDefaultTarget(nextDefaultTarget);
  if (
    !validatedNextTarget.ok
    || !validatedNextTarget.target
    || validatedNextTarget.target.runtime !== effectiveRuntime
    || (
      providerOverride !== undefined
      && effectiveRuntime === 'builtin'
      && validatedNextTarget.target.providerId !== providerOverride
    )
  ) {
    return {
      success: false,
      code: providerOverride !== undefined ? 'invalid_provider_id' : 'invalid_default_target',
      error: validatedNextTarget.ok
        ? `Constructed defaultTarget is inconsistent with requested runtime '${effectiveRuntime}'${providerOverride !== undefined ? ` and providerId '${providerOverride}'` : ''}.`
        : validatedNextTarget.error,
    };
  }

  let persisted: Awaited<ReturnType<typeof updateEmployeeDefaultsInStore>>;
  try {
    persisted = await updateEmployeeDefaultsInStore(
      employee.id,
      {
        defaultTarget: nextDefaultTarget,
        // Only persist an explicitly requested permission change (or legacy
        // defaultTarget backfill permissionMode); never project an implicit
        // runtime-change permission rewrite the caller did not ask for.
        ...(parsedOverrides.overrides.permissionMode !== undefined
          && resolved.permissionMode !== undefined
          ? { permissionMode: resolved.permissionMode }
          : (legacyBackfillPermissionMode !== undefined
            ? { permissionMode: legacyBackfillPermissionMode }
            : {})),
        expectedTeamAgentId: employee.teamAgentId,
        expectedActiveSessionId: activeSessionId,
        expectedUpdatedAt: employee.updatedAt,
        expectedDefaultTargetJson: JSON.stringify(employee.defaultTarget ?? null),
        expectedPermissionMode: employee.permissionMode ?? null,
        expectedStoreRaw: initialStoreRaw,
      },
      { homeDir: deps.homeDir },
    );
  } catch (error) {
    if (error instanceof EmployeesStoreReadError) {
      return {
        success: false,
        code: classifyEmployeeStoreReadError(error),
        error: error.message,
      };
    }
    if (error instanceof EmployeeStoreWriteError) {
      return {
        success: false,
        code: EMPLOYEE_UPDATE_STORE_WRITE_FAILED_CODE,
        error: error.message,
      };
    }
    return {
      success: false,
      code: EMPLOYEE_UPDATE_STORE_WRITE_FAILED_CODE,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  if (!persisted.ok) {
    return {
      success: false,
      code: persisted.code,
      error: persisted.error,
    };
  }

  return {
    success: true,
    employee: persisted.employee,
    data: persisted.employee,
    employeeId: persisted.employee.id,
    teamId: persisted.employee.teamAgentId,
  };
}

export async function handleEmployeeRename(
  payload: { employeeId?: string; id?: string; name?: string },
  deps?: EmployeeStoreOptions & {
    updateMetadata?: typeof updateSessionMetadata;
  },
): Promise<EmployeeAdminResult> {
  const employeeId = (payload.employeeId ?? payload.id ?? '').trim();
  const nextName = typeof payload.name === 'string' ? payload.name.trim() : '';
  if (!employeeId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee rename requires <employeeId>.',
    };
  }
  if (!nextName) {
    return {
      success: false,
      code: 'NAME_REQUIRED',
      error: 'employee rename requires --name <name>.',
    };
  }
  if (isEmployeeDeleted(employeeId, { homeDir: deps?.homeDir })) {
    return {
      success: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${employeeId}' has been deleted.`,
    };
  }

  const roster = listEmployees(undefined, { homeDir: deps?.homeDir, readOnly: true });
  const current = roster.find(item => item.id === employeeId);
  if (current && roster.some(item => item !== current && item.activeSessionId === current.activeSessionId)) {
    return { success: false, code: 'EMPLOYEE_OWNER_CONFLICT', error: 'Conflicting active session owners.' };
  }
  let updated: EmployeeRecord | null;
  try {
    updated = renameEmployee(employeeId, nextName, { homeDir: deps?.homeDir });
  } catch (error) {
    if (error instanceof DuplicateEmployeeNameError) {
      return {
        success: false,
        code: error.code,
        error: error.message,
      };
    }
    throw error;
  }

  if (!updated) {
    return {
      success: false,
      code: 'employee_not_found',
      error: `Employee '${employeeId}' not found.`,
    };
  }

  if (updated.activeSessionId) {
    try {
      await (deps?.updateMetadata ?? updateSessionMetadata)(updated.activeSessionId, {
        title: updated.name,
        titleSource: 'user',
      });
    } catch {
      return { success: false, code: 'SESSION_TITLE_SYNC_FAILED',
        error: 'Employee name saved but session title sync failed. Retry the rename.' };
    }
  }

  return {
    success: true,
    employee: updated,
    data: updated,
    sessionId: updated.activeSessionId,
  };
}

export async function handleEmployeeRemove(
  payload: { employeeId?: string; id?: string },
  deps?: Partial<EmployeeAdminDeps>,
): Promise<EmployeeAdminResult> {
  const employeeId = (payload.employeeId ?? payload.id ?? '').trim();
  if (!employeeId) {
    return {
      success: false,
      code: 'ARGUMENT_REQUIRED',
      error: 'employee remove requires <employeeId>.',
    };
  }
  if (isEmployeeDeleted(employeeId, { homeDir: deps?.homeDir })) {
    return {
      success: false,
      code: 'EMPLOYEE_DELETED',
      error: `Employee '${employeeId}' has already been deleted.`,
    };
  }
  const result = removeEmployee(employeeId, { homeDir: deps?.homeDir });
  if (!result) {
    return {
      success: false,
      code: 'employee_not_found',
      error: `Employee '${employeeId}' not found.`,
    };
  }

  const deleteSessionFn = deps?.deleteSession ?? (deps?.homeDir ? undefined : deleteSession);
  if (deleteSessionFn) {
    for (const sid of result.sessionIds) {
      try {
        await deleteSessionFn(sid, { kind: 'user-delete' });
      } catch (err) {
        console.warn(`[employee-remove] Best-effort session delete failed for ${sid}:`, err);
      }
    }
  }

  return {
    success: true,
    removed: true,
    employeeId: result.removed.id,
    teamId: result.removed.teamAgentId,
    name: result.removed.name,
    removedSessionIds: result.sessionIds,
    data: {
      removed: true,
      employeeId: result.removed.id,
      teamId: result.removed.teamAgentId,
      name: result.removed.name,
      removedSessionIds: result.sessionIds,
    },
  };
}
