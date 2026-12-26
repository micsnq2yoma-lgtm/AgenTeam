import { DispatchPanel } from '../DispatchPanel';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { deleteSession, getSessions, updateSession, type SessionMetadata } from '@/api/sessionClient';
import ConfirmDialog from '@/components/ConfirmDialog';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import { ChevronDownIcon, CloseIcon, EditIcon, LoaderIcon, PlusIcon, SaveIcon, TeamIcon, TrashIcon, ZapIcon } from '@/components/icons';
import { ModelVendorIcon, resolveProviderIconHint } from '@/components/ModelVendorIcon';
import { useToast } from '@/components/Toast';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
  resolveSelectedModelEffortConfig,
} from '@/utils/modelPickerEffort';
import { CUSTOM_EVENTS } from '../../../shared/constants';
import { isProviderAvailable } from '@/config/configService';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import {
  findDuplicateEmployeeInTeam,
  formatDuplicateEmployeeNameError,
} from '../../../shared/employeeName';
import {
  createEmployee,
  deleteEmployee,
  listEmployees,
  updateEmployee,
  type EmployeeDefaultTarget,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import {
  getDefaultTeamLeaderRoleTitle,
  getDefaultTeamMemberRoleTitle,
  syncTeamLeaderAfterEmployeeSave,
} from '@/config/services/teamLeaderService';
import type { TemplatePermissionMode } from '@/features/team-templates/builtinTemplates';
import { provisionEmployeeSession } from '@/features/team-templates/templateProvisioner';
import { actions as taskCenterActions } from '@/hooks/taskCenterStore';
import { useConfig } from '@/hooks/useConfig';
import { useAntigravityCatalog } from '@/hooks/useAntigravityCatalog';
import { useRuntimeDetections } from '@/hooks/useRuntimeDetections';
import { useRuntimeModelCatalog } from '@/hooks/useRuntimeModelCatalog';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  filterVisibleProvidersForModelMenu,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import {
  findRuntimeModel,
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
  resolveRuntimeModelDisplayName,
} from '@/utils/modelDisplayName';
import { openExternal } from '@/utils/openExternal';
import { resolveEffectiveEmployeeTarget } from '@/utils/employeeEffectiveTarget';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
  executionTargetFromLegacyMetadata,
} from '../../../shared/executionTarget';
import { isLeaderEmployee } from '../../../shared/leaderEmployee';
import { isRuntimeBackedProvider, type RuntimeBackedProviderIdentity } from '../../../shared/providerExecution';
import { mapPermissionModeAcrossRuntimes } from '../../../shared/runtimeBirthFields';
import { CC_MODELS, type RuntimeSource, type RuntimeType } from '../../../shared/types/runtime';
import { workspacePathsEqual } from '../../../shared/workspacePath';
import {
  employeeTeamId,
  filterTeamEmployeeSessions,
  projectIdentityIds,
  teamIdForProject,
} from '../../../shared/teamOwnership';

interface TeamEmployeesTabProps {
  agentDir: string;
}

interface EmployeeFormState {
  id: string | null;
  name: string;
  roleTitle: string;
  runtime: string;
  providerId: string;
  model: string;
  reasoningEffort: string;
  coordinatorGuardrails: NonNullable<EmployeeRecord['coordinatorGuardrails']>;
  permissionMode: string;
}

const EMPTY_FORM: EmployeeFormState = {
  id: null,
  name: '',
  roleTitle: '',
  runtime: '',
  providerId: '',
  model: '',
  reasoningEffort: '',
  coordinatorGuardrails: {},
  permissionMode: '',
};

const RUNTIME_OPTIONS = [
  { value: '', labelKey: 'agentSettings.employees.inheritTeam' },
  { value: 'builtin', label: 'AgenTeam' },
  { value: 'antigravity', label: 'Antigravity CLI' },
  { value: 'claude-code', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
] as const;

const PERMISSION_OPTIONS = [
  { value: '', labelKey: 'agentSettings.employees.inheritTeam' },
  { value: 'plan', labelKey: 'agentSettings.permission.plan' },
  { value: 'auto', labelKey: 'agentSettings.permission.auto' },
  { value: 'smartAuto', labelKey: 'agentSettings.permission.smartAuto' },
  { value: 'fullAgency', labelKey: 'agentSettings.permission.fullAgency' },
] as const;

const CLAUDE_CODE_SELECTABLE_MODELS = CC_MODELS
  .filter((item) => item.value.trim().length > 0);

function mapFormPermissionToTemplateMode(permissionMode: string): TemplatePermissionMode | undefined {
  switch (permissionMode) {
    case 'plan':
      return 'plan';
    case 'auto':
      return 'ask';
    case 'smartAuto':
      return 'auto';
    case 'fullAgency':
      return 'full_access';
    default:
      return undefined;
  }
}

function buildDefaultTarget(form: EmployeeFormState): EmployeeDefaultTarget | undefined {
  const target: EmployeeDefaultTarget = {};
  const model = form.model.trim();
  if (form.runtime) target.runtime = form.runtime;
  if (form.providerId) {
    target.providerId = form.providerId;
  } else if (model && form.runtime === 'antigravity') {
    target.providerId = ANTIGRAVITY_CLI_PROVIDER_ID;
  } else if (model && form.runtime === 'claude-code') {
    target.providerId = CLAUDE_CODE_CLI_PROVIDER_ID;
  }
  if (model) target.model = model;
  if (form.reasoningEffort) target.reasoningEffort = form.reasoningEffort;
  return Object.keys(target).length > 0 ? target : undefined;
}

interface TeamDefaultRuntimeIdentity {
  runtime: RuntimeType;
  runtimeSource: RuntimeSource | null;
}

function resolveEmployeeRuntimeIdentity(
  target: EmployeeDefaultTarget | undefined,
  teamDefault?: TeamDefaultRuntimeIdentity | null,
): { runtime: RuntimeType | null; runtimeSource: RuntimeSource | null } {
  const rawRuntime = target?.runtime?.trim() ?? '';
  const rawProviderId = target?.providerId?.trim() ?? '';
  const model = target?.model?.trim() ?? '';
  const reasoningEffort = target?.reasoningEffort?.trim() ?? '';

  if (!rawRuntime && !rawProviderId && !model && !reasoningEffort) {
    return teamDefault
      ? { runtime: teamDefault.runtime, runtimeSource: teamDefault.runtimeSource }
      : { runtime: null, runtimeSource: null };
  }
  if (rawRuntime === 'antigravity' || rawProviderId === ANTIGRAVITY_CLI_PROVIDER_ID) {
    return { runtime: 'antigravity', runtimeSource: 'system-cli' };
  }
  if (rawRuntime === 'claude-code' || rawProviderId === CLAUDE_CODE_CLI_PROVIDER_ID) {
    return { runtime: 'claude-code', runtimeSource: 'system-cli' };
  }
  if (rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    return { runtime: 'codex', runtimeSource: 'managed-provider' };
  }
  if (rawRuntime === 'codex' || rawProviderId === SYSTEM_CODEX_PROVIDER_ID) {
    return { runtime: 'codex', runtimeSource: 'system-cli' };
  }
  return { runtime: 'builtin', runtimeSource: null };
}

export function buildEmployeeSessionTargetPatch(
  target: EmployeeDefaultTarget | undefined,
  teamDefault?: TeamDefaultRuntimeIdentity | null,
) {
  const rawRuntime = target?.runtime?.trim() ?? '';
  const rawProviderId = target?.providerId?.trim() ?? '';
  const model = target?.model?.trim() ?? '';
  const reasoningEffort = target?.reasoningEffort?.trim() ?? '';

  if (!rawRuntime && !rawProviderId && !model && !reasoningEffort) {
    return {
      runtime: teamDefault ? teamDefault.runtime : null,
      runtimeSource: teamDefault ? teamDefault.runtimeSource : null,
      activeTarget: null,
      providerId: null,
      model: null,
      reasoningEffort: null,
      providerExecutionIdentity: null,
    };
  }

  const resolved = resolveEmployeeRuntimeIdentity(target, teamDefault);
  const sessionRuntime: RuntimeType = resolved.runtime ?? 'builtin';
  const runtimeSource: RuntimeSource | undefined = resolved.runtimeSource ?? undefined;
  let sessionProviderId: string | null = null;
  let providerExecutionIdentity: RuntimeBackedProviderIdentity | null = null;

  if (rawProviderId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
    sessionProviderId = CODEX_SUBSCRIPTION_PROVIDER_ID;
    if (model) {
      providerExecutionIdentity = {
        kind: 'runtime-backed-provider',
        providerId: CODEX_SUBSCRIPTION_PROVIDER_ID,
        runtime: 'codex',
        runtimeSource: 'managed-provider',
        model,
      };
    }
  } else if (sessionRuntime === 'builtin') {
    sessionProviderId = rawProviderId || null;
  }

  const activeTarget = model
    ? executionTargetFromLegacyMetadata({
        runtime: sessionRuntime,
        runtimeSource,
        providerId: rawProviderId || undefined,
        model,
        reasoningEffort: reasoningEffort || undefined,
      })
    : null;

  return {
    runtime: sessionRuntime,
    runtimeSource: runtimeSource ?? null,
    activeTarget,
    providerId: sessionProviderId,
    model: model || null,
    reasoningEffort: reasoningEffort || 'default',
    providerExecutionIdentity,
  };
}

function buildSessionPermissionPatch(
  permissionMode: string,
  targetRuntime: RuntimeType | null,
): { permissionMode?: string | null } {
  const trimmed = permissionMode.trim();
  if (!trimmed) return { permissionMode: null };
  const effectiveRuntime: RuntimeType = targetRuntime ?? 'builtin';
  const mapped = mapPermissionModeAcrossRuntimes(trimmed, effectiveRuntime);
  return mapped ? { permissionMode: mapped } : {};
}

function formatEmployeePermissionLabel(
  mode: string | undefined,
  t: (key: string) => string,
): string {
  const raw = mode?.trim();
  if (!raw) return '';
  switch (raw) {
    case 'plan':
    case 'suggest':
    case 'read-only-unattended':
      return t('agentSettings.permission.plan');
    case 'auto':
    case 'accept-edits':
    case 'auto-edit':
    case 'default':
    case 'acceptEdits':
      return t('agentSettings.permission.auto');
    case 'smartAuto':
      return t('agentSettings.permission.smartAuto');
    case 'fullAgency':
    case 'full-auto':
    case 'dangerously-skip-permissions':
    case 'bypassPermissions':
    case 'yolo':
      return t('agentSettings.permission.fullAgency');
    default:
      return raw;
  }
}

function formatRuntimeLabel(runtime?: string): string {
  switch (runtime) {
    case 'builtin': return 'AgenTeam';
    case 'antigravity': return 'Antigravity CLI';
    case 'claude-code': return 'Claude Code';
    case 'codex': return 'Codex';
    default: return runtime ?? '';
  }
}

export default function TeamEmployeesTab({ agentDir }: TeamEmployeesTabProps) {
  const { t, i18n } = useTranslation('settings');
  const { t: tChat } = useTranslation('chat');
  const { config, projects, providers, apiKeys, providerVerifyStatus } = useConfig();
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const modelTriggerRef = useRef<HTMLButtonElement>(null);
  const [rowPickerEmployeeId, setRowPickerEmployeeId] = useState<string | null>(null);
  const rowTriggerRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());
  const activeRowTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pendingRowTargetRef = useRef<{ employee: EmployeeRecord; target: EmployeeDefaultTarget | null } | null>(null);
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => { toastRef.current = toast; }, [toast]);
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);

  const project = useMemo(
    () => projects.find((item) => workspacePathsEqual(item.path, agentDir)),
    [projects, agentDir],
  );
  const projectAgentId = project?.agentId;
  const projectId = project?.id;
  const teamAgentId = project ? teamIdForProject(project) : '';
  // Legacy employees may still carry the old `project.id` while new records use
  // the reconciled `project.agentId`; both identify the same live team.
  // Keyed on primitives so a refreshed config object cannot retrigger the loader.
  const teamIdentityIds = useMemo(
    () => projectIdentityIds({ agentId: projectAgentId, id: projectId }),
    [projectAgentId, projectId],
  );
  const teamAgent = useMemo(
    () => config?.agents?.find((item) => teamIdentityIds.includes(item.id)) ?? null,
    [config?.agents, teamIdentityIds],
  );
  const teamDefaultRuntime = useMemo<TeamDefaultRuntimeIdentity | null>(() => {
    if (!teamAgent) return null;
    const runtime = (teamAgent.runtime ?? 'builtin') as RuntimeType;
    if (runtime === 'builtin') {
      if (teamAgent.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID) {
        return { runtime: 'codex', runtimeSource: 'managed-provider' };
      }
      return { runtime: 'builtin', runtimeSource: null };
    }
    const source: RuntimeSource =
      teamAgent.runtimeConfig?.source ??
      (runtime === 'codex' && teamAgent.providerId === CODEX_SUBSCRIPTION_PROVIDER_ID
        ? 'managed-provider'
        : 'system-cli');
    return { runtime, runtimeSource: source };
  }, [teamAgent]);

  const [employees, setEmployees] = useState<EmployeeRecord[]>([]);
  const [sessionsById, setSessionsById] = useState<ReadonlyMap<string, SessionMetadata>>(() => new Map());
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<EmployeeFormState>(EMPTY_FORM);
  const [deleteTarget, setDeleteTarget] = useState<EmployeeRecord | null>(null);

  const isMountedRef = useRef(true);
  useEffect(() => {
    isMountedRef.current = true;
    return () => { isMountedRef.current = false; };
  }, []);

  const getEffectiveTarget = useCallback(
    (emp: EmployeeRecord | null | undefined): EmployeeDefaultTarget | undefined => {
      if (!emp) return undefined;
      const activeSession = emp.activeSessionId ? sessionsById.get(emp.activeSessionId) : undefined;
      return resolveEffectiveEmployeeTarget(emp, activeSession, teamDefaultRuntime?.runtime);
    },
    [sessionsById, teamDefaultRuntime?.runtime],
  );

  const upsertLocalSession = useCallback((meta: SessionMetadata | null | undefined) => {
    if (!meta?.id) return;
    setSessionsById((prev) => {
      const next = new Map(prev);
      next.set(meta.id, meta);
      return next;
    });
  }, []);

  const scopeTeamData = useCallback(
    (list: EmployeeRecord[], sessions: SessionMetadata[]) => {
      const pathSessionIds = new Set(sessions.map((item) => item.id));
      const scopedEmployees = list.filter((emp) => {
        const ownerTeamId = employeeTeamId(emp);
        if (ownerTeamId) return teamIdentityIds.includes(ownerTeamId);
        // Legacy incomplete record without teamAgentId stays with its bound sessions.
        const bound = [emp.activeSessionId, ...(emp.archivedSessionIds ?? [])];
        return bound.some((id) => typeof id === 'string' && pathSessionIds.has(id));
      });
      return {
        employees: scopedEmployees,
        sessions: filterTeamEmployeeSessions(sessions, scopedEmployees, teamIdentityIds, {
          includeUnscopedLegacy: true,
        }),
      };
    },
    [teamIdentityIds],
  );

  const rosterGeneration = useRef(0);
  const refresh = useCallback(async () => {
    const generation = ++rosterGeneration.current;
    if (!teamAgentId) {
      setEmployees([]);
      setSessionsById(new Map());
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      // Fetch the whole store and scope locally: a server-side filter by the
      // single canonical id would hide legacy records bound to `project.id`.
      const [list, sessions] = await Promise.all([
        listEmployees(),
        getSessions(agentDir, { includeContinued: true }).catch(() => [] as SessionMetadata[]),
      ]);
      const scoped = scopeTeamData(list, sessions);
      if (isMountedRef.current && generation === rosterGeneration.current) {
        setEmployees(scoped.employees);
        setSessionsById(new Map(scoped.sessions.map((item) => [item.id, item])));
      }
    } catch (err) {
      if (isMountedRef.current) {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.loadFailed'));
      }
    } finally {
      if (isMountedRef.current) setLoading(false);
    }
  }, [agentDir, scopeTeamData, teamAgentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    if (!teamAgentId) return;
    const handleExternalRename = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string } | undefined>).detail;
      if (detail?.source === 'team-employees-tab') return;
      const generation = ++rosterGeneration.current;
      void Promise.all([
        listEmployees(),
        getSessions(agentDir, { includeContinued: true }).catch(() => [] as SessionMetadata[]),
      ])
        .then(([list, sessions]) => {
          if (isMountedRef.current && generation === rosterGeneration.current) {
            const scoped = scopeTeamData(list, sessions);
            setEmployees(scoped.employees);
            setSessionsById(new Map(scoped.sessions.map((item) => [item.id, item])));
          }
        })
        .catch(() => {});
    };
    const handleExternalConfigChange = (event: Event) => {
      const detail = (
        event as CustomEvent<{ sessionId?: string; metadata?: SessionMetadata | null; source?: string } | undefined>
      ).detail;
      if (!detail || detail.source === 'team-employees-tab') return;
      if (detail.metadata?.id) {
        upsertLocalSession(detail.metadata);
        return;
      }
      if (detail.sessionId) {
        void getSessions(agentDir, { includeContinued: true })
          .then((sessions) => {
            if (isMountedRef.current) {
              setSessionsById((prev) => {
                const next = new Map(filterTeamEmployeeSessions(
                  sessions,
                  employees,
                  teamIdentityIds,
                  { includeUnscopedLegacy: true },
                ).map((item) => [item.id, item]));
                for (const prevSession of prev.values()) {
                  if (!next.has(prevSession.id)) next.set(prevSession.id, prevSession);
                }
                return next;
              });
            }
          })
          .catch(() => {});
      }
    };
    window.addEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, handleExternalRename);
    window.addEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, handleExternalConfigChange);
    return () => {
      window.removeEventListener(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, handleExternalRename);
      window.removeEventListener(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, handleExternalConfigChange);
    };
  }, [agentDir, employees, scopeTeamData, teamAgentId, teamIdentityIds, upsertLocalSession]);

  const openCreateForm = useCallback(() => {
    setForm(EMPTY_FORM);
    setFormOpen(true);
  }, []);

  const openEditForm = useCallback((emp: EmployeeRecord) => {
    const effective = getEffectiveTarget(emp);
    setForm({
      id: emp.id,
      name: emp.name,
      roleTitle: emp.roleTitle ?? '',
      runtime: effective?.runtime ?? '',
      providerId: effective?.providerId ?? '',
      model: effective?.model ?? '',
      reasoningEffort: effective?.reasoningEffort ?? '',
      coordinatorGuardrails: emp.coordinatorGuardrails ?? {},
      permissionMode: emp.permissionMode ?? '',
    });
    setFormOpen(true);
  }, [getEffectiveTarget]);

  const closeForm = useCallback(() => {
    if (saving) return;
    setFormOpen(false);
    setForm(EMPTY_FORM);
  }, [saving]);

  const isFormLeader = isLeaderEmployee({
    name: form.name,
    roleTitle: form.roleTitle,
  });

  const handleToggleFormLeader = useCallback((checked: boolean) => {
    setForm((prev) => {
      if (checked) {
        if (isLeaderEmployee({ roleTitle: prev.roleTitle })) {
          return prev;
        }
        return {
          ...prev,
          roleTitle: getDefaultTeamLeaderRoleTitle(i18n.language),
        };
      }
      const needsNonLeaderTitle = isLeaderEmployee({ name: prev.name, roleTitle: '' });
      if (needsNonLeaderTitle) {
        return {
          ...prev,
          roleTitle: getDefaultTeamMemberRoleTitle(i18n.language),
        };
      }
      if (isLeaderEmployee({ roleTitle: prev.roleTitle })) {
        return {
          ...prev,
          roleTitle: '',
        };
      }
      return prev;
    });
  }, [i18n.language]);

  const duplicateNameError = useMemo(() => {
    if (saving || !formOpen) return null;
    const trimmedName = form.name.trim();
    if (!trimmedName || !teamAgentId) return null;
    const duplicate = findDuplicateEmployeeInTeam(
      employees,
      teamIdentityIds,
      trimmedName,
      form.id || undefined,
    );
    return duplicate ? formatDuplicateEmployeeNameError(trimmedName) : null;
  }, [employees, form.id, form.name, formOpen, saving, teamAgentId, teamIdentityIds]);

  const handleSubmit = useCallback(async () => {
    const trimmedName = form.name.trim();
    if (!trimmedName || !teamAgentId || saving) return;
    const duplicate = findDuplicateEmployeeInTeam(
      employees,
      teamIdentityIds,
      trimmedName,
      form.id || undefined,
    );
    if (duplicate) {
      toastRef.current.error(formatDuplicateEmployeeNameError(trimmedName));
      return;
    }
    setSaving(true);
    try {
      const defaultTarget = buildDefaultTarget(form);
      const memberRoleTitle = getDefaultTeamMemberRoleTitle(i18n.language);
      if (form.id) {
        const existingBeforeSave = employees.find((item) => item.id === form.id);
        const wasLeaderBefore = isLeaderEmployee(existingBeforeSave);
        const updated = await updateEmployee(form.id, {
          name: trimmedName,
          roleTitle: form.roleTitle.trim() ? form.roleTitle.trim() : null,
          defaultTarget: defaultTarget ?? null,
          ...(existingBeforeSave?.coordinatorGuardrails || Object.values(form.coordinatorGuardrails).some(Boolean)
            ? { coordinatorGuardrails: form.coordinatorGuardrails } : {}),
          permissionMode: form.permissionMode || null,
        });
        const isLeaderNow = isLeaderEmployee(updated);
        const { demotedEmployees } = await syncTeamLeaderAfterEmployeeSave({
          teamAgentId,
          teamAgentIds: teamIdentityIds,
          savedEmployee: updated,
          wasLeaderBefore,
          isLeaderNow,
          memberRoleTitle,
          teamEmployees: employees,
        });
        const demotedById = new Map(demotedEmployees.map((item) => [item.id, item]));
        let sessionSyncOk = true;
        const prevRuntime = resolveEmployeeRuntimeIdentity(getEffectiveTarget(existingBeforeSave), teamDefaultRuntime).runtime;
        const nextRuntime = resolveEmployeeRuntimeIdentity(defaultTarget, teamDefaultRuntime).runtime;
        const runtimeChanged = Boolean(prevRuntime && nextRuntime && prevRuntime !== nextRuntime);
        if (updated.activeSessionId) {
          const targetPatch = buildEmployeeSessionTargetPatch(defaultTarget, teamDefaultRuntime);
          const permissionPatch = buildSessionPermissionPatch(form.permissionMode, targetPatch.runtime);
          const sessionPatch = {
            title: trimmedName,
            titleSource: 'user' as const,
            ...targetPatch,
            ...permissionPatch,
          };
          try {
            const updatedMeta = await updateSession(updated.activeSessionId, sessionPatch);
            if (isMountedRef.current) {
              upsertLocalSession(updatedMeta);
            }
            window.dispatchEvent(
              new CustomEvent(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, {
                detail: {
                  sessionId: updated.activeSessionId,
                  metadata: updatedMeta,
                  patch: { ...targetPatch, ...permissionPatch },
                  source: 'team-employees-tab',
                },
              }),
            );
          } catch (syncErr) {
            sessionSyncOk = false;
            console.warn('[TeamEmployeesTab] Failed to sync employee session metadata:', syncErr);
          } finally {
            taskCenterActions.refreshSessions();
          }
        } else {
          taskCenterActions.refreshSessions();
        }
        if (!isMountedRef.current) return;
        setEmployees((prev) => prev.map((item) => {
          if (item.id === updated.id) return updated;
          return demotedById.get(item.id) ?? item;
        }));
        window.dispatchEvent(
          new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
            detail: { sessionId: updated.activeSessionId, title: trimmedName, source: 'team-employees-tab' },
          }),
        );
        if (!sessionSyncOk) {
          toastRef.current.warning(tRef.current('agentSettings.employees.sessionSyncFailed'));
        } else if (runtimeChanged) {
          toastRef.current.info(tRef.current('agentSettings.employees.runtimeChangeNextSession'));
        } else {
          toastRef.current.success(tRef.current('agentSettings.employees.updated'));
        }
      } else {
        const session = await provisionEmployeeSession({
          agentDir,
          name: trimmedName,
          runtime: form.runtime,
          providerId: form.providerId,
          model: form.model,
          reasoningEffort: form.reasoningEffort,
          permissionMode: mapFormPermissionToTemplateMode(form.permissionMode),
        });
        let created: EmployeeRecord;
        try {
          created = await createEmployee({
            teamAgentId,
            name: trimmedName,
            ...(form.roleTitle.trim() ? { roleTitle: form.roleTitle.trim() } : {}),
            ...(defaultTarget ? { defaultTarget } : {}),
            ...(Object.values(form.coordinatorGuardrails).some(Boolean)
              ? { coordinatorGuardrails: form.coordinatorGuardrails } : {}),
            ...(form.permissionMode ? { permissionMode: form.permissionMode } : {}),
            activeSessionId: session.id,
          });
        } catch (createErr) {
          try {
            await deleteSession(session.id);
          } catch {
            // Best-effort orphan session cleanup; preserve the original error.
          }
          throw createErr;
        }
        const isLeaderNow = isLeaderEmployee(created);
        const { demotedEmployees } = await syncTeamLeaderAfterEmployeeSave({
          teamAgentId,
          teamAgentIds: teamIdentityIds,
          savedEmployee: created,
          wasLeaderBefore: false,
          isLeaderNow,
          memberRoleTitle,
          teamEmployees: employees,
        });
        const demotedById = new Map(demotedEmployees.map((item) => [item.id, item]));
        taskCenterActions.refreshSessions();
        if (!isMountedRef.current) return;
        upsertLocalSession(session);
        setEmployees((prev) => [
          ...prev.map((item) => demotedById.get(item.id) ?? item),
          created,
        ]);
        window.dispatchEvent(
          new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
            detail: { sessionId: created.activeSessionId, title: trimmedName, source: 'team-employees-tab' },
          }),
        );
        toastRef.current.success(tRef.current('agentSettings.employees.created'));
      }
      setFormOpen(false);
      setForm(EMPTY_FORM);
    } catch (err) {
      if (isMountedRef.current) {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.saveFailed'));
      }
    } finally {
      if (isMountedRef.current) setSaving(false);
    }
  }, [agentDir, employees, form, getEffectiveTarget, i18n.language, saving, teamAgentId, teamIdentityIds, teamDefaultRuntime, upsertLocalSession]);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    try {
      if (await deleteEmployee(target.id) === false) {
        throw new Error(tRef.current('agentSettings.common.deleteFailed'));
      }
      rosterGeneration.current++;
      if (!isMountedRef.current) return;
      setEmployees((prev) => prev.filter((item) => item.id !== target.id));
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
          detail: { source: 'team-employees-tab' },
        }),
      );
      toastRef.current.success(tRef.current('agentSettings.common.deleteSuccess'));
    } catch (err) {
      if (isMountedRef.current) {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.deleteFailed'));
      }
    }
  }, [deleteTarget]);

  const selectedProvider = useMemo(
    () => providers.find((item) => item.id === form.providerId),
    [providers, form.providerId],
  );

  const availableProviders = useMemo(
    () => filterVisibleProvidersForModelMenu(
      providers.filter((provider) => (
        provider.models.length > 0
        && (!apiKeys || isProviderAvailable(provider, apiKeys, providerVerifyStatus ?? {}))
      )),
    ),
    [apiKeys, providerVerifyStatus, providers],
  );

  const pickerActive = formOpen || rowPickerEmployeeId !== null;
  const runtimeDetection = useRuntimeDetections(pickerActive);
  const antigravityCatalog = useAntigravityCatalog({
    detection: runtimeDetection.detections.antigravity,
    enabled: pickerActive && runtimeDetection.detections.antigravity.installed,
    onRedetect: runtimeDetection.retry,
  });
  const hasManagedCodex = useMemo(
    () => availableProviders.some((p) => isRuntimeBackedProvider(p)),
    [availableProviders],
  );
  const codexCatalog = useRuntimeModelCatalog(
    'codex',
    pickerActive && runtimeDetection.detections.codex.installed && !hasManagedCodex,
  );
  const normalizedAgyModels = useMemo(
    () => normalizeAntigravityRuntimeModels(antigravityCatalog.models),
    [antigravityCatalog.models],
  );

  const handleQuickUpdateEmployeeTarget = useCallback(async (
    emp: EmployeeRecord,
    nextTarget: EmployeeDefaultTarget | null,
  ) => {
    setSaving(true);
    try {
      const prevRuntime = resolveEmployeeRuntimeIdentity(getEffectiveTarget(emp), teamDefaultRuntime).runtime;
      const nextRuntime = resolveEmployeeRuntimeIdentity(nextTarget ?? undefined, teamDefaultRuntime).runtime;
      const runtimeChanged = Boolean(prevRuntime && nextRuntime && prevRuntime !== nextRuntime);
      const updated = await updateEmployee(emp.id, {
        defaultTarget: nextTarget,
      });
      let sessionSyncOk = true;
      if (updated.activeSessionId) {
        const targetPatch = buildEmployeeSessionTargetPatch(nextTarget ?? undefined, teamDefaultRuntime);
        try {
          const updatedMeta = await updateSession(updated.activeSessionId, targetPatch);
          if (isMountedRef.current) {
            upsertLocalSession(updatedMeta);
          }
          window.dispatchEvent(
            new CustomEvent(CUSTOM_EVENTS.SESSION_CONFIG_CHANGED, {
              detail: {
                sessionId: updated.activeSessionId,
                metadata: updatedMeta,
                patch: targetPatch,
                source: 'team-employees-tab',
              },
            }),
          );
        } catch (syncErr) {
          sessionSyncOk = false;
          console.warn('[TeamEmployeesTab] Failed to sync employee session target:', syncErr);
        } finally {
          taskCenterActions.refreshSessions();
        }
      } else {
        taskCenterActions.refreshSessions();
      }
      if (!isMountedRef.current) return;
      setEmployees((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.SESSION_TITLE_CHANGED, {
          detail: { sessionId: updated.activeSessionId, title: updated.name, source: 'team-employees-tab' },
        }),
      );
      if (!sessionSyncOk) {
        toastRef.current.warning(tRef.current('agentSettings.employees.sessionSyncFailed'));
      } else if (runtimeChanged) {
        toastRef.current.info(tRef.current('agentSettings.employees.runtimeChangeNextSession'));
      } else {
        toastRef.current.success(tRef.current('agentSettings.employees.updated'));
      }
    } catch (err) {
      if (isMountedRef.current) {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.saveFailed'));
      }
    } finally {
      if (isMountedRef.current) setSaving(false);
    }
  }, [getEffectiveTarget, teamDefaultRuntime, upsertLocalSession]);

  const buildModelPickerGroups = useCallback((
    onPick: (selection: {
      runtime: string;
      providerId: string;
      model: string;
      effortChoices: readonly string[] | null;
      defaultReasoningEffort?: string;
    }) => void,
  ): ModelPickerGroup[] => {
    const list: ModelPickerGroup[] = availableProviders.map((provider) => {
      const runtime = isRuntimeBackedProvider(provider) ? 'codex' : 'builtin';
      const iconVendorHint = resolveProviderIconHint(provider);
      return {
        id: provider.id,
        name: provider.name,
        iconVendorHint,
        iconVendorName: provider.name,
        models: provider.models.map((m) => {
          const effort = resolveProviderModelEffortConfig(provider, m);
          return {
            id: m.model,
            name: m.modelName || m.model,
            groupId: provider.id,
            groupName: provider.name,
            modalities: m.inputModalities,
            effortChoices: effort.effortChoices,
            hideReasoningEffort: m.hideReasoningEffort === true,
            defaultReasoningEffort: effort.defaultReasoningEffort,
            effortDescriptions: effort.effortDescriptions,
            select: () => {
              onPick({
                runtime,
                providerId: provider.id,
                model: m.model,
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
              });
            },
          };
        }),
      };
    });

    if (antigravityCatalog.readiness !== 'not_installed') {
      if (antigravityCatalog.readiness === 'protocol_outdated') {
        list.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          models: [],
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
              <span className="text-[var(--warning)]">{tChat('input.antigravityStatus.needsUpdate')}</span>
              <button
                type="button"
                className="shrink-0 text-[var(--accent)] hover:underline"
                onClick={() => void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL)}
              >
                {tChat('input.antigravityStatus.updateAction')}
              </button>
            </div>
          ),
        });
      } else if (antigravityCatalog.readiness === 'auth_required') {
        list.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          models: [],
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
              <span className="text-[var(--ink-muted)]">{tChat('input.antigravityStatus.notLoggedIn')}</span>
              <button
                type="button"
                className="shrink-0 text-[var(--accent)] hover:underline"
                onClick={() => void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL)}
              >
                {tChat('input.antigravityStatus.loginAction')}
              </button>
            </div>
          ),
        });
      } else {
        const agyLoading = antigravityCatalog.loading && normalizedAgyModels.length === 0;
        const agyError = (antigravityCatalog.error || antigravityCatalog.readiness === 'unavailable')
          && normalizedAgyModels.length === 0;
        list.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: Boolean(agyError),
          notice: agyError ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
              <span>{tChat('input.runtimeModelCatalogFailed')}</span>
              <button
                type="button"
                className="shrink-0 text-[var(--accent)] hover:underline"
                onClick={() => antigravityCatalog.refresh()}
              >
                {tChat('input.refreshModelCatalog')}
              </button>
            </div>
          ) : agyLoading ? (
            <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]">
              <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              {tChat('input.modelCatalogLoading')}
            </div>
          ) : undefined,
          models: normalizedAgyModels.map((model) => {
            const effort = resolveRuntimeModelEffortConfig('antigravity', model, normalizedAgyModels);
            return {
              id: model.value,
              name: model.displayName,
              groupId: ANTIGRAVITY_CLI_PROVIDER_ID,
              groupName: 'Antigravity',
              effortChoices: effort.effortChoices,
              defaultReasoningEffort: effort.defaultReasoningEffort,
              effortDescriptions: effort.effortDescriptions,
              select: () => {
                onPick({
                  runtime: 'antigravity',
                  providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
                  model: model.value,
                  effortChoices: effort.effortChoices,
                  defaultReasoningEffort: effort.defaultReasoningEffort,
                });
              },
            };
          }),
        });
      }
    }

    if (runtimeDetection.detections['claude-code'].installed) {
      list.push({
        id: CLAUDE_CODE_CLI_PROVIDER_ID,
        name: 'Claude Code',
        iconVendorHint: 'claude',
        models: CLAUDE_CODE_SELECTABLE_MODELS.map((model) => {
          const effort = resolveRuntimeModelEffortConfig('claude-code', model);
          return {
            id: model.value,
            name: model.displayName || model.value,
            groupId: CLAUDE_CODE_CLI_PROVIDER_ID,
            groupName: 'Claude Code',
            effortChoices: effort.effortChoices,
            defaultReasoningEffort: effort.defaultReasoningEffort,
            effortDescriptions: effort.effortDescriptions,
            select: () => {
              onPick({
                runtime: 'claude-code',
                providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
                model: model.value,
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
              });
            },
          };
        }),
      });
    }

    if (runtimeDetection.detections.codex.installed && !hasManagedCodex) {
      const codexLoading = codexCatalog.loading && codexCatalog.models.length === 0;
      const codexError = codexCatalog.error && codexCatalog.models.length === 0;
      if (codexCatalog.models.length > 0 || codexLoading || codexError) {
        list.push({
          id: SYSTEM_CODEX_PROVIDER_ID,
          name: 'Codex CLI',
          iconVendorHint: 'openai',
          hasWarning: Boolean(codexError),
          notice: codexError ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
              <span>{tChat('input.runtimeModelCatalogFailed')}</span>
              <button
                type="button"
                className="shrink-0 text-[var(--accent)] hover:underline"
                onClick={() => codexCatalog.retry()}
              >
                {tChat('input.refreshModelCatalog')}
              </button>
            </div>
          ) : codexLoading ? (
            <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]">
              <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              {tChat('input.modelCatalogLoading')}
            </div>
          ) : undefined,
          models: codexCatalog.models.map((model) => {
            const effort = resolveRuntimeModelEffortConfig('codex', model);
            return {
              id: model.value,
              name: model.displayName || model.value,
              groupId: SYSTEM_CODEX_PROVIDER_ID,
              groupName: 'Codex CLI',
              effortChoices: effort.effortChoices,
              defaultReasoningEffort: effort.defaultReasoningEffort,
              effortDescriptions: effort.effortDescriptions,
              select: () => {
                onPick({
                  runtime: 'codex',
                  providerId: SYSTEM_CODEX_PROVIDER_ID,
                  model: model.value,
                  effortChoices: effort.effortChoices,
                  defaultReasoningEffort: effort.defaultReasoningEffort,
                });
              },
            };
          }),
        });
      }
    }

    return list;
  }, [
    antigravityCatalog,
    availableProviders,
    codexCatalog,
    hasManagedCodex,
    normalizedAgyModels,
    runtimeDetection.detections,
    tChat,
  ]);

  const modelPickerGroups = useMemo<ModelPickerGroup[]>(
    () => buildModelPickerGroups(({ runtime, providerId, model, effortChoices, defaultReasoningEffort }) => {
      setForm((prev) => ({
        ...prev,
        runtime,
        providerId,
        model,
        reasoningEffort: reconcileReasoningEffortForChoices(prev.reasoningEffort, effortChoices, {
          defaultReasoningEffort,
          emptyValue: '',
        }),
      }));
      setModelPickerOpen(false);
    }),
    [buildModelPickerGroups],
  );

  const rowPickerEmployee = useMemo(
    () => (rowPickerEmployeeId ? employees.find((e) => e.id === rowPickerEmployeeId) ?? null : null),
    [employees, rowPickerEmployeeId],
  );

  const rowPickerEffectiveTarget = useMemo(
    () => getEffectiveTarget(rowPickerEmployee),
    [getEffectiveTarget, rowPickerEmployee],
  );

  const rowPickerGroups = useMemo<ModelPickerGroup[]>(() => {
    if (!rowPickerEmployee) return [];
    return buildModelPickerGroups(({ runtime, providerId, model, effortChoices, defaultReasoningEffort }) => {
      const nextEffort = reconcileReasoningEffortForChoices(
        rowPickerEffectiveTarget?.reasoningEffort,
        effortChoices,
        { defaultReasoningEffort, emptyValue: '' },
      );
      const nextTarget: EmployeeDefaultTarget = {
        runtime,
        providerId,
        model,
        ...(nextEffort ? { reasoningEffort: nextEffort } : {}),
      };
      // Coalesce with a same-tick onReasoningEffortChange call from ChatModelPickerPopover
      // when selecting a staged model + effort tier in one click.
      pendingRowTargetRef.current = { employee: rowPickerEmployee, target: nextTarget };
      setRowPickerEmployeeId(null);
      queueMicrotask(() => {
        const pending = pendingRowTargetRef.current;
        if (!pending) return;
        pendingRowTargetRef.current = null;
        void handleQuickUpdateEmployeeTarget(pending.employee, pending.target);
      });
    });
  }, [buildModelPickerGroups, handleQuickUpdateEmployeeTarget, rowPickerEffectiveTarget?.reasoningEffort, rowPickerEmployee]);

  const rowPickerSelectedGroupId = useMemo(() => {
    const target = rowPickerEffectiveTarget;
    if (!target) return undefined;
    if (target.runtime === 'antigravity' || target.providerId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      return ANTIGRAVITY_CLI_PROVIDER_ID;
    }
    if (target.runtime === 'claude-code' || target.providerId === CLAUDE_CODE_CLI_PROVIDER_ID) {
      return CLAUDE_CODE_CLI_PROVIDER_ID;
    }
    const provider = target.providerId ? providers.find((p) => p.id === target.providerId) : undefined;
    if (target.providerId === SYSTEM_CODEX_PROVIDER_ID || (target.runtime === 'codex' && !provider)) {
      return SYSTEM_CODEX_PROVIDER_ID;
    }
    return target.providerId || undefined;
  }, [providers, rowPickerEffectiveTarget]);

  const rowPickerSelectedModelId = useMemo(() => {
    const model = rowPickerEffectiveTarget?.model;
    if (!model) return undefined;
    if (rowPickerSelectedGroupId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      return findAntigravityRuntimeModel(normalizedAgyModels, model)?.value ?? model;
    }
    if (rowPickerSelectedGroupId === CLAUDE_CODE_CLI_PROVIDER_ID) {
      return findRuntimeModel(CC_MODELS, model, 'claude-code')?.value ?? model;
    }
    if (rowPickerSelectedGroupId === SYSTEM_CODEX_PROVIDER_ID) {
      return findRuntimeModel(codexCatalog.models, model, 'codex')?.value ?? model;
    }
    return model;
  }, [codexCatalog.models, normalizedAgyModels, rowPickerEffectiveTarget?.model, rowPickerSelectedGroupId]);

  const rowPickerEffortConfig = useMemo(
    () => resolveSelectedModelEffortConfig({
      runtime: rowPickerEffectiveTarget?.runtime,
      providerId: rowPickerEffectiveTarget?.providerId,
      model: rowPickerEffectiveTarget?.model,
      availableProviders,
      normalizedAgyModels,
      claudeCodeModels: CLAUDE_CODE_SELECTABLE_MODELS,
      codexCliModels: codexCatalog.models,
    }),
    [
      availableProviders,
      codexCatalog.models,
      normalizedAgyModels,
      rowPickerEffectiveTarget?.model,
      rowPickerEffectiveTarget?.providerId,
      rowPickerEffectiveTarget?.runtime,
    ],
  );

  const rowPickerModelDisplayName = useMemo(() => {
    const target = rowPickerEffectiveTarget;
    if (!target?.model) return t('agentSettings.employees.inheritTeam');
    if (rowPickerSelectedGroupId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      return resolveAntigravityModelDisplayName(normalizedAgyModels, target.model, target.model);
    }
    if (rowPickerSelectedGroupId === CLAUDE_CODE_CLI_PROVIDER_ID) {
      return resolveRuntimeModelDisplayName(CC_MODELS, target.model, target.model, 'claude-code');
    }
    if (rowPickerSelectedGroupId === SYSTEM_CODEX_PROVIDER_ID) {
      return resolveRuntimeModelDisplayName(codexCatalog.models, target.model, target.model, 'codex');
    }
    const provider = target.providerId ? providers.find((p) => p.id === target.providerId) : undefined;
    return resolveProviderModelDisplayName(provider, target.model, target.model);
  }, [codexCatalog.models, normalizedAgyModels, providers, rowPickerEffectiveTarget, rowPickerSelectedGroupId, t]);

  const formSelectedGroupId = form.runtime === 'antigravity' || form.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
    ? ANTIGRAVITY_CLI_PROVIDER_ID
    : form.runtime === 'claude-code' || form.providerId === CLAUDE_CODE_CLI_PROVIDER_ID
      ? CLAUDE_CODE_CLI_PROVIDER_ID
      : form.providerId === SYSTEM_CODEX_PROVIDER_ID || (form.runtime === 'codex' && !selectedProvider)
        ? SYSTEM_CODEX_PROVIDER_ID
        : form.providerId || undefined;

  const formSelectedModelId = formSelectedGroupId === ANTIGRAVITY_CLI_PROVIDER_ID
    ? findAntigravityRuntimeModel(normalizedAgyModels, form.model)?.value ?? (form.model || undefined)
    : formSelectedGroupId === CLAUDE_CODE_CLI_PROVIDER_ID
      ? findRuntimeModel(CC_MODELS, form.model, 'claude-code')?.value ?? (form.model || undefined)
      : formSelectedGroupId === SYSTEM_CODEX_PROVIDER_ID
        ? findRuntimeModel(codexCatalog.models, form.model, 'codex')?.value ?? (form.model || undefined)
        : form.model || undefined;

  const activeEffortConfig = useMemo(
    () => resolveSelectedModelEffortConfig({
      runtime: form.runtime,
      providerId: form.providerId,
      model: form.model,
      availableProviders,
      normalizedAgyModels,
      claudeCodeModels: CLAUDE_CODE_SELECTABLE_MODELS,
      codexCliModels: codexCatalog.models,
    }),
    [
      availableProviders,
      codexCatalog.models,
      form.model,
      form.providerId,
      form.runtime,
      normalizedAgyModels,
    ],
  );

  const formModelDisplayName = useMemo(() => {
    if (!form.model) return t('agentSettings.employees.inheritTeam');
    if (formSelectedGroupId === ANTIGRAVITY_CLI_PROVIDER_ID) {
      return resolveAntigravityModelDisplayName(normalizedAgyModels, form.model, form.model);
    }
    if (formSelectedGroupId === CLAUDE_CODE_CLI_PROVIDER_ID) {
      return resolveRuntimeModelDisplayName(CC_MODELS, form.model, form.model, 'claude-code');
    }
    if (formSelectedGroupId === SYSTEM_CODEX_PROVIDER_ID) {
      return resolveRuntimeModelDisplayName(codexCatalog.models, form.model, form.model, 'codex');
    }
    if (selectedProvider) {
      return resolveProviderModelDisplayName(selectedProvider, form.model, form.model);
    }
    return form.model;
  }, [codexCatalog.models, form.model, formSelectedGroupId, normalizedAgyModels, selectedProvider, t]);

  const handleRuntimeChange = useCallback((value: string) => {
    setForm((prev) => {
      let nextProviderId = prev.providerId;
      if (value === 'antigravity') {
        nextProviderId = prev.providerId === ANTIGRAVITY_CLI_PROVIDER_ID ? prev.providerId : '';
      } else if (value === 'claude-code') {
        nextProviderId = prev.providerId === CLAUDE_CODE_CLI_PROVIDER_ID ? prev.providerId : '';
      } else if (value === 'codex') {
        const currentProvider = providers.find((item) => item.id === prev.providerId);
        if (
          prev.providerId
          && prev.providerId !== SYSTEM_CODEX_PROVIDER_ID
          && !isRuntimeBackedProvider(currentProvider)
        ) {
          nextProviderId = '';
        }
      } else if (
        prev.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
        || prev.providerId === CLAUDE_CODE_CLI_PROVIDER_ID
        || prev.providerId === SYSTEM_CODEX_PROVIDER_ID
      ) {
        nextProviderId = '';
      }
      return {
        ...prev,
        runtime: value,
        providerId: nextProviderId,
      };
    });
  }, [providers]);

  const runtimeSelectOptions = useMemo<SelectOption[]>(
    () => RUNTIME_OPTIONS.map((opt) => ({
      value: opt.value,
      label: 'labelKey' in opt ? t(opt.labelKey) : opt.label,
    })),
    [t],
  );

  const permissionSelectOptions = useMemo<SelectOption[]>(
    () => PERMISSION_OPTIONS.map((opt) => ({
      value: opt.value,
      label: t(opt.labelKey),
    })),
    [t],
  );

  const teamDefaultDisplay = useMemo(() => {
    const runtime = teamAgent?.runtime ?? 'builtin';
    const providerId = teamAgent?.providerId ?? project?.providerId;
    const rawModel = runtime === 'builtin'
      ? (teamAgent?.model ?? project?.model ?? '')
      : (teamAgent?.runtimeConfig?.model ?? teamAgent?.model ?? '');
    const rawEffort = runtime === 'builtin'
      ? (teamAgent?.reasoningEffort ?? '')
      : (teamAgent?.runtimeConfig?.reasoningEffort ?? teamAgent?.reasoningEffort ?? '');
    if (!rawModel) return null;
    const teamProvider = providerId ? providers.find((p) => p.id === providerId) : undefined;
    const modelName = runtime === 'antigravity'
      ? resolveAntigravityModelDisplayName(normalizedAgyModels, rawModel, rawModel)
      : runtime === 'claude-code' || runtime === 'codex'
        ? resolveRuntimeModelDisplayName(
            runtime === 'claude-code' ? CC_MODELS : codexCatalog.models,
            rawModel,
            rawModel,
            runtime as RuntimeType,
          )
        : resolveProviderModelDisplayName(teamProvider, rawModel, rawModel);
    const effortLabel = rawEffort && rawEffort !== 'default'
      ? formatReasoningEffortLabel(rawEffort, tChat)
      : '';
    return {
      modelId: rawModel,
      modelName,
      summary: [modelName, effortLabel].filter(Boolean).join(' · '),
    };
  }, [codexCatalog.models, normalizedAgyModels, project?.model, project?.providerId, providers, tChat, teamAgent]);

  if (!project) {
    return (
      <div className="flex items-center justify-center py-12">
        <span className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</span>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto px-6 py-4">
      <div className="mx-auto max-w-4xl space-y-3 pb-6">
        {teamAgentId && <DispatchPanel key={teamAgentId} teamId={teamAgentId} settings />}
        {/* Header */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <TeamIcon className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
            <h3 className="truncate text-sm font-semibold text-[var(--ink)]">{t('agentSettings.employees.title')}</h3>
            <span className="shrink-0 rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
              {employees.length}
            </span>
          </div>
          <button
            type="button"
            onClick={openCreateForm}
            disabled={formOpen}
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-[var(--button-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
          >
            <PlusIcon className="h-3.5 w-3.5" />
            <span>{t('agentSettings.employees.add')}</span>
          </button>
        </div>

        {/* Create / Edit Form */}
        {formOpen && (
          <div className="rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-5 shadow-xs" data-employee-form>
            <div className="mb-4 flex items-center justify-between">
              <h4 className="text-sm font-semibold text-[var(--ink)]">
                {form.id ? t('agentSettings.employees.editTitle') : t('agentSettings.employees.createTitle')}
              </h4>
              <button
                type="button"
                onClick={closeForm}
                disabled={saving}
                aria-label={t('agentSettings.common.cancel')}
                className="rounded-md p-1 text-[var(--ink-muted)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
              >
                <CloseIcon className="h-4 w-4" />
              </button>
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.employees.nameLabel')}
                </span>
                <input
                  type="text"
                  value={form.name}
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                  placeholder={t('agentSettings.employees.namePlaceholder')}
                  disabled={saving}
                  aria-invalid={Boolean(duplicateNameError)}
                  className={`h-9 w-full rounded-lg border bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none ${
                    duplicateNameError
                      ? 'border-[var(--danger)] focus:border-[var(--danger)]'
                      : 'border-[var(--line-strong)] focus:border-[var(--accent)]'
                  }`}
                />
                {duplicateNameError && (
                  <p role="alert" className="mt-1 text-xs text-[var(--danger)]">
                    {duplicateNameError}
                  </p>
                )}
              </label>

              <div className="block">
                <label className="block">
                  <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                    {t('agentSettings.employees.roleTitleLabel')}
                  </span>
                  <input
                    type="text"
                    value={form.roleTitle}
                    onChange={(e) => setForm((prev) => ({ ...prev, roleTitle: e.target.value }))}
                    placeholder={t('agentSettings.employees.roleTitlePlaceholder')}
                    disabled={saving}
                    className="h-9 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                  />
                </label>
                <label className="mt-2 inline-flex cursor-pointer items-center gap-2 text-xs text-[var(--ink-muted)] select-none">
                  <input
                    type="checkbox"
                    checked={isFormLeader}
                    onChange={(e) => handleToggleFormLeader(e.target.checked)}
                    disabled={saving}
                    className="h-3.5 w-3.5 rounded border-[var(--line-strong)] accent-[var(--accent)]"
                  />
                  <span>{t('agentSettings.employees.setAsTeamLeader')}</span>
                </label>
              </div>

              <div className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.runtime')}
                </span>
                <CustomSelect
                  value={form.runtime}
                  options={runtimeSelectOptions}
                  onChange={handleRuntimeChange}
                  disabled={saving}
                  ariaLabel={t('agentSettings.basics.runtime')}
                  className="w-full"
                />
              </div>

              <div className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.permission')}
                </span>
                <CustomSelect
                  value={form.permissionMode}
                  options={permissionSelectOptions}
                  onChange={(value) => setForm((prev) => ({ ...prev, permissionMode: value }))}
                  disabled={saving}
                  ariaLabel={t('agentSettings.basics.permission')}
                  className="w-full"
                />
              </div>

              <fieldset className="flex flex-wrap gap-4 text-sm sm:col-span-2" disabled={saving}>
                <legend className="mb-1 text-xs font-medium text-[var(--ink-muted)]">{t('agentSettings.employees.guardrails')}</legend>
                {(['forbidDirectCodeWrites', 'noWaitDispatch'] as const).map(key => (
                  <label key={key} className="flex items-center gap-2">
                    <input type="checkbox" checked={!!form.coordinatorGuardrails[key]} onChange={event => {
                      const checked = event.currentTarget.checked;
                      setForm(prev => ({ ...prev, coordinatorGuardrails: { ...prev.coordinatorGuardrails, [key]: checked } }));
                    }} />
                    {t(`agentSettings.employees.${key}`)}
                  </label>
                ))}
              </fieldset>

              <div className="block sm:col-span-2">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.model')}
                </span>
                <button
                  ref={modelTriggerRef}
                  type="button"
                  disabled={saving}
                  aria-label={t('agentSettings.basics.model')}
                  aria-expanded={modelPickerOpen}
                  aria-haspopup="dialog"
                  data-employee-model-trigger
                  onClick={() => setModelPickerOpen((prev) => !prev)}
                  className={`flex h-9 w-full items-center justify-between gap-2 rounded-lg border border-[var(--line-strong)] px-3 text-left text-sm transition-colors hover:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 ${
                    modelPickerOpen ? 'bg-[var(--hover-bg)]' : 'bg-[var(--paper)] hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    {form.model ? (
                      <ModelVendorIcon
                        modelId={form.model}
                        modelName={formModelDisplayName}
                        className="h-4 w-4 shrink-0"
                      />
                    ) : (
                      <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />
                    )}
                    <span className="inline-flex min-w-0 items-baseline flex-1 gap-2">
                      <span className={`min-w-0 flex-1 truncate ${form.model ? 'text-[var(--ink)]' : 'text-[var(--ink-muted)]'}`}>
                        {formModelDisplayName}
                      </span>
                      {activeEffortConfig.effortChoices !== null && form.reasoningEffort && form.reasoningEffort !== 'default' && (
                        <span className="shrink-0 text-xs text-[var(--ink-muted)]">
                          {formatReasoningEffortLabel(form.reasoningEffort, tChat)}
                        </span>
                      )}
                    </span>
                  </span>
                  <ChevronDownIcon
                    aria-hidden="true"
                    className={`h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)] transition-transform ${
                      modelPickerOpen ? 'rotate-180' : ''
                    }`}
                  />
                </button>
                <ChatModelPickerPopover
                  open={modelPickerOpen && !saving}
                  onClose={() => setModelPickerOpen(false)}
                  anchorRef={modelTriggerRef}
                  placement="bottom-start"
                  groups={modelPickerGroups}
                  selectedGroupId={formSelectedGroupId}
                  selectedModelId={formSelectedModelId}
                  reasoningEffort={form.reasoningEffort || 'default'}
                  onReasoningEffortChange={(effort) => {
                    setForm((prev) => ({
                      ...prev,
                      reasoningEffort: effort === 'default' ? '' : effort,
                    }));
                  }}
                  activeEffortChoices={activeEffortConfig.effortChoices}
                  activeDefaultReasoningEffort={activeEffortConfig.defaultReasoningEffort}
                  activeEffortDescriptions={activeEffortConfig.effortDescriptions}
                  activeModelDisplayName={formModelDisplayName}
                  topAction={{
                    label: t('agentSettings.employees.inheritTeam'),
                    icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
                    selected: !form.model && !form.providerId,
                    onSelect: () => {
                      setForm((prev) => ({
                        ...prev,
                        providerId: '',
                        model: '',
                        reasoningEffort: '',
                      }));
                    },
                  }}
                />
              </div>
            </div>

            <div className="mt-5 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={closeForm}
                disabled={saving}
                className="rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3.5 py-1.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-50"
              >
                {t('agentSettings.common.cancel')}
              </button>
              <button
                type="button"
                onClick={() => void handleSubmit()}
                disabled={saving || !form.name.trim() || Boolean(duplicateNameError)}
                className="flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
              >
                {saving ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <SaveIcon className="h-3.5 w-3.5" />}
                <span>{t('agentSettings.common.save')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Compact High-Density Roster List */}
        {loading ? (
          <div className="flex h-28 items-center justify-center">
            <LoaderIcon className="h-5 w-5 animate-spin text-[var(--ink-muted)]" />
          </div>
        ) : employees.length === 0 ? (
          <div className="flex h-28 items-center justify-center rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] text-sm text-[var(--ink-subtle)]">
            {t('agentSettings.employees.empty')}
          </div>
        ) : (
          <div
            data-employee-roster-list
            className="divide-y divide-[var(--line)] overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)]"
          >
            {employees.map((emp) => {
              const isLeader = isLeaderEmployee(emp);
              const effectiveTarget = getEffectiveTarget(emp);
              const empProvider = effectiveTarget?.providerId
                ? providers.find((p) => p.id === effectiveTarget.providerId)
                : undefined;
              const hasExplicitTarget = Boolean(effectiveTarget?.model || effectiveTarget?.runtime || effectiveTarget?.providerId);
              const runtimeLabel = !effectiveTarget?.model && effectiveTarget?.runtime
                ? formatRuntimeLabel(effectiveTarget.runtime)
                : '';
              const formattedModel = effectiveTarget?.model
                ? effectiveTarget.runtime === 'antigravity' || effectiveTarget.providerId === ANTIGRAVITY_CLI_PROVIDER_ID
                  ? resolveAntigravityModelDisplayName(normalizedAgyModels, effectiveTarget.model, effectiveTarget.model)
                  : effectiveTarget.runtime === 'claude-code' || effectiveTarget.providerId === CLAUDE_CODE_CLI_PROVIDER_ID
                    ? resolveRuntimeModelDisplayName(CC_MODELS, effectiveTarget.model, effectiveTarget.model, 'claude-code')
                    : effectiveTarget.runtime === 'codex' && effectiveTarget.providerId !== CODEX_SUBSCRIPTION_PROVIDER_ID
                      ? resolveRuntimeModelDisplayName(codexCatalog.models, effectiveTarget.model, effectiveTarget.model, 'codex')
                      : resolveProviderModelDisplayName(empProvider, effectiveTarget.model, effectiveTarget.model)
                : '';
              const formattedEffort = effectiveTarget?.reasoningEffort && effectiveTarget.reasoningEffort !== 'default'
                ? formatReasoningEffortLabel(effectiveTarget.reasoningEffort, tChat)
                : '';
              const providerOnlyLabel = !formattedModel && !runtimeLabel && effectiveTarget?.providerId
                ? (empProvider?.name || effectiveTarget.providerId)
                : '';
              const overrideSummary = [formattedModel || runtimeLabel || providerOnlyLabel, formattedEffort]
                .filter(Boolean)
                .join(' · ');
              const inheritLabel = teamDefaultDisplay
                ? `${t('agentSettings.employees.inheritTeamShort')} · ${teamDefaultDisplay.summary}`
                : t('agentSettings.employees.inheritTeam');
              const pillLabel = hasExplicitTarget ? (overrideSummary || inheritLabel) : inheritLabel;
              const pillModelId = effectiveTarget?.model || (!hasExplicitTarget ? teamDefaultDisplay?.modelId : undefined);
              const pillModelName = formattedModel || (!hasExplicitTarget ? teamDefaultDisplay?.modelName : undefined) || '';
              const isRowPickerOpen = rowPickerEmployeeId === emp.id;
              const permissionLabel = formatEmployeePermissionLabel(emp.permissionMode, t);
              const avatarInitial = Array.from(emp.name.trim())[0]?.toUpperCase() || '?';

              return (
                <div
                  key={emp.id}
                  data-employee-row={emp.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-2 transition-colors hover:bg-[var(--hover-bg)]/60"
                >
                  {/* Left: Compact avatar + name + leader/role badge */}
                  <div className="flex min-w-0 flex-1 items-center gap-2.5">
                    <span
                      aria-hidden="true"
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${
                        isLeader
                          ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                          : 'bg-[var(--paper-inset)] text-[var(--ink-muted)]'
                      }`}
                    >
                      {avatarInitial}
                    </span>
                    <span className="min-w-0 truncate text-sm font-medium text-[var(--ink)]">
                      {emp.name}
                    </span>
                    {emp.roleTitle && (
                      <span
                        title={emp.roleTitle}
                        className={`max-w-32 shrink-0 truncate whitespace-nowrap rounded-full px-1.5 py-0.5 text-xs font-medium ${
                          isLeader
                            ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                            : 'bg-[var(--paper-inset)] text-[var(--ink-muted)]'
                        }`}
                      >
                        {emp.roleTitle}
                      </span>
                    )}
                    {permissionLabel && (
                      <span className="hidden shrink-0 whitespace-nowrap rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink-muted)] md:inline-flex">
                        {permissionLabel}
                      </span>
                    )}
                  </div>

                  {/* Right: Inline model+effort quick pill + compact icon actions */}
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      ref={(el) => {
                        if (el) rowTriggerRefs.current.set(emp.id, el);
                        else rowTriggerRefs.current.delete(emp.id);
                      }}
                      disabled={saving}
                      aria-label={`${t('agentSettings.basics.model')} ${emp.name}`}
                      aria-expanded={isRowPickerOpen}
                      aria-haspopup="dialog"
                      data-employee-row-model-trigger={emp.id}
                      onClick={() => {
                        if (isRowPickerOpen) {
                          setRowPickerEmployeeId(null);
                          return;
                        }
                        activeRowTriggerRef.current = rowTriggerRefs.current.get(emp.id) ?? null;
                        setRowPickerEmployeeId(emp.id);
                      }}
                      className={`inline-flex max-w-64 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                        isRowPickerOpen
                          ? 'border-[var(--accent)] bg-[var(--hover-bg)] text-[var(--ink)]'
                          : hasExplicitTarget
                            ? 'border-[var(--line-strong)] bg-[var(--paper)] text-[var(--ink)] hover:border-[var(--accent)] hover:bg-[var(--hover-bg)]'
                            : 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
                      }`}
                    >
                      {pillModelId ? (
                        <ModelVendorIcon
                          modelId={pillModelId}
                          modelName={pillModelName || pillModelId}
                          className="h-3.5 w-3.5 shrink-0"
                        />
                      ) : (
                        <ZapIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                      )}
                      <span className="min-w-0 truncate">{pillLabel}</span>
                      <ChevronDownIcon
                        aria-hidden="true"
                        className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${
                          isRowPickerOpen ? 'rotate-180' : ''
                        }`}
                      />
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        onClick={() => openEditForm(emp)}
                        aria-label={`${t('agentSettings.common.edit')} ${emp.name}`}
                        className="rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                      >
                        <EditIcon className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeleteTarget(emp)}
                        aria-label={`${t('agentSettings.common.delete')} ${emp.name}`}
                        className="rounded-md p-1.5 text-[var(--ink-muted)] transition-colors hover:bg-[var(--error-bg)] hover:text-[var(--error)]"
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {rowPickerEmployee && (
        <ChatModelPickerPopover
          open={!saving}
          onClose={() => setRowPickerEmployeeId(null)}
          anchorRef={activeRowTriggerRef}
          placement="bottom-end"
          groups={rowPickerGroups}
          selectedGroupId={rowPickerSelectedGroupId}
          selectedModelId={rowPickerSelectedModelId}
          reasoningEffort={rowPickerEffectiveTarget?.reasoningEffort || 'default'}
          onReasoningEffortChange={(effort) => {
            const pending = pendingRowTargetRef.current;
            if (pending && pending.employee.id === rowPickerEmployee.id && pending.target) {
              const merged: EmployeeDefaultTarget = {
                ...pending.target,
                ...(effort === 'default' ? {} : { reasoningEffort: effort }),
              };
              if (effort === 'default') delete merged.reasoningEffort;
              pendingRowTargetRef.current = { ...pending, target: merged };
              return;
            }
            if (!rowPickerEffectiveTarget?.model) return;
            const nextTarget: EmployeeDefaultTarget = {
              ...rowPickerEffectiveTarget,
              ...(effort === 'default' ? {} : { reasoningEffort: effort }),
            };
            if (effort === 'default') delete nextTarget.reasoningEffort;
            void handleQuickUpdateEmployeeTarget(rowPickerEmployee, nextTarget);
          }}
          activeEffortChoices={rowPickerEffortConfig.effortChoices}
          activeDefaultReasoningEffort={rowPickerEffortConfig.defaultReasoningEffort}
          activeEffortDescriptions={rowPickerEffortConfig.effortDescriptions}
          activeModelDisplayName={rowPickerModelDisplayName}
          topAction={{
            label: t('agentSettings.employees.inheritTeam'),
            icon: <ZapIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--ink-muted)]" />,
            selected: !rowPickerEffectiveTarget?.model && !rowPickerEffectiveTarget?.providerId,
            onSelect: () => {
              pendingRowTargetRef.current = null;
              setRowPickerEmployeeId(null);
              void handleQuickUpdateEmployeeTarget(rowPickerEmployee, null);
            },
          }}
        />
      )}

      {deleteTarget && (
        <ConfirmDialog
          title={t('agentSettings.employees.deleteTitle')}
          message={t('agentSettings.employees.deleteMessage', { name: deleteTarget.name })}
          confirmText={t('agentSettings.common.delete')}
          cancelText={t('agentSettings.common.cancel')}
          confirmVariant="danger"
          onConfirm={() => void handleConfirmDelete()}
          onCancel={() => setDeleteTarget(null)}
        />
      )}
    </div>
  );
}
