import { normalizeCoordinatorGuardrails, type CoordinatorGuardrails } from '../../shared/types/employee';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { isProjectArchived, isProjectVisibleToUser, type WorkspaceTemplateSource } from '../../shared/config-types';
import { buildProactiveAgentTogglePatch } from '../../shared/proactiveAgentPolicy';
import {
  executionTargetFromLegacyMetadata,
  type ExecutionTarget,
} from '../../shared/executionTarget';
import type { AgentConfig } from '../../shared/types/agent';
import { resolveInheritedAgentPermissionMode } from '../../shared/runtimeBirthFields';
import type { RuntimeSource, RuntimeType } from '../../shared/types/runtime';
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
  getEmployeeById,
  isEmployeeDeleted,
  isSafeEmployeeIdentifier,
  isSessionDeleted,
  listEmployees,
  removeAutoPromotedPlaceholderForSession,
  removeEmployee,
  removeEmployeeById,
  removeEmployeeIdentityFile,
  renameEmployee,
  resolveAgenTeamHomeDir,
  upsertEmployee,
  writeEmployeeIdentityFile,
  type EmployeeRecord,
  type EmployeeStoreOptions,
} from './employee-store';

import { currentEmployee, persistReset, readResetRoster, readResetSession, type ResetDependencies } from './reset-persistence';
import { resolveResetTarget } from './reset-target';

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
 * non-builtin), applying explicit `permissionMode`, and keeping background
 * token-burning features (`heartbeat`, `memoryAutoUpdate`, `memoryEvolution`)
 * disabled by default.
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

  const { agentId, projectId, workspacePath } = registered;
  const modifyProjects = deps?.modifyProjects ?? atomicModifyProjects;
  const modifyConfig = deps?.modifyConfig ?? atomicModifyConfig;

  try {
    await modifyProjects((projects) =>
      projects.map((project) => {
        if (project.id !== projectId && project.agentId !== agentId) return project;
        const next = {
          ...project,
          name,
          displayName: name,
          templateSource,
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
        return {
          ...agent,
          ...buildProactiveAgentTogglePatch(agent, false),
          name,
          ...(icon ? { icon } : {}),
          ...(permissionMode ? { permissionMode } : {}),
        };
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
    heartbeatEnabled: false,
    memoryAutoUpdateEnabled: false,
    memoryEvolutionEnabled: false,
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
  payload: { teamId?: string; teamAgentId?: string } = {},
  options?: EmployeeStoreOptions,
): EmployeeAdminResult {
  const teamAgentId = (payload.teamId ?? payload.teamAgentId ?? '').trim() || undefined;
  const employees = listEmployees({ teamAgentId }, options);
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
  const buildEmployeeRecord = (sessionId: string): EmployeeRecord => ({
    id: employeeId,
    teamAgentId: teamId,
    name,
    ...(roleTitle ? { roleTitle } : {}),
    defaultTarget,
    ...(coordinatorGuardrails ? { coordinatorGuardrails } : {}),
    ...(resolvedOverrides.resolved.permissionMode
      ? { permissionMode: resolvedOverrides.resolved.permissionMode }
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
          ...(resolvedOverrides.resolved.permissionMode
            ? { permissionMode: resolvedOverrides.resolved.permissionMode }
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
    if (resolvedOverrides.resolved.permissionMode !== undefined) {
      metadata.permissionMode = resolvedOverrides.resolved.permissionMode;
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
  const employee = getEmployeeById(employeeId, options);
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
  const sendFn = deps.sendInbox ?? handleAdminInbox;
  const delivered = await sendFn(
    deps.callerSessionId,
    {
      toSessionId: activeSessionId,
      prompt,
      expectedOwnerEmployeeId: employee.id,
      ...(messageId ? { messageId } : {}),
      ...(payload.resultMode ? { resultMode: payload.resultMode } : {}),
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
      const target = resolveResetTarget(employee, old);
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
    return {
      success: false, code: 'RESET_FAILED',
      error: error instanceof Error ? error.message : 'Employee reset failed.',
    };
  }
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
      // Best-effort session title sync; employee roster is already persisted.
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
