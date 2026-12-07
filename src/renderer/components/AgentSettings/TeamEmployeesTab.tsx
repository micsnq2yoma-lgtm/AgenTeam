import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import { CloseIcon, EditIcon, LoaderIcon, PlusIcon, SaveIcon, TeamIcon, TrashIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import {
  createEmployee,
  deleteEmployee,
  listEmployees,
  updateEmployee,
  type EmployeeDefaultTarget,
  type EmployeeRecord,
} from '@/config/services/employeeService';
import { useConfig } from '@/hooks/useConfig';
import { workspacePathsEqual } from '../../../shared/workspacePath';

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

const EFFORT_OPTIONS = [
  { value: '', labelKey: 'agentSettings.employees.inheritTeam' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
] as const;

function buildDefaultTarget(form: EmployeeFormState): EmployeeDefaultTarget | undefined {
  const target: EmployeeDefaultTarget = {};
  if (form.runtime) target.runtime = form.runtime;
  if (form.providerId) target.providerId = form.providerId;
  if (form.model.trim()) target.model = form.model.trim();
  if (form.reasoningEffort) target.reasoningEffort = form.reasoningEffort;
  return Object.keys(target).length > 0 ? target : undefined;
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
  const { t } = useTranslation('settings');
  const { projects, providers } = useConfig();
  const toast = useToast();
  const toastRef = useRef(toast);
  useEffect(() => { toastRef.current = toast; }, [toast]);
  const tRef = useRef(t);
  useEffect(() => { tRef.current = t; }, [t]);

  const project = useMemo(
    () => projects.find((item) => workspacePathsEqual(item.path, agentDir)),
    [projects, agentDir],
  );
  const teamAgentId = project?.agentId ?? project?.id ?? '';

  const [employees, setEmployees] = useState<EmployeeRecord[]>([]);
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

  const refresh = useCallback(async () => {
    if (!teamAgentId) {
      setEmployees([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const list = await listEmployees(teamAgentId);
      if (isMountedRef.current) setEmployees(list);
    } catch (err) {
      if (isMountedRef.current) {
        toastRef.current.error(err instanceof Error ? err.message : tRef.current('agentSettings.common.loadFailed'));
      }
    } finally {
      if (isMountedRef.current) setLoading(false);
    }
  }, [teamAgentId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const openCreateForm = useCallback(() => {
    setForm(EMPTY_FORM);
    setFormOpen(true);
  }, []);

  const openEditForm = useCallback((emp: EmployeeRecord) => {
    setForm({
      id: emp.id,
      name: emp.name,
      roleTitle: emp.roleTitle ?? '',
      runtime: emp.defaultTarget?.runtime ?? '',
      providerId: emp.defaultTarget?.providerId ?? '',
      model: emp.defaultTarget?.model ?? '',
      reasoningEffort: emp.defaultTarget?.reasoningEffort ?? '',
      permissionMode: emp.permissionMode ?? '',
    });
    setFormOpen(true);
  }, []);

  const closeForm = useCallback(() => {
    if (saving) return;
    setFormOpen(false);
    setForm(EMPTY_FORM);
  }, [saving]);

  const handleSubmit = useCallback(async () => {
    const trimmedName = form.name.trim();
    if (!trimmedName || !teamAgentId || saving) return;
    setSaving(true);
    try {
      const defaultTarget = buildDefaultTarget(form);
      if (form.id) {
        const updated = await updateEmployee(form.id, {
          name: trimmedName,
          roleTitle: form.roleTitle.trim() ? form.roleTitle.trim() : null,
          defaultTarget: defaultTarget ?? null,
          permissionMode: form.permissionMode || null,
        });
        if (!isMountedRef.current) return;
        setEmployees((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
        toastRef.current.success(tRef.current('agentSettings.employees.updated'));
      } else {
        const created = await createEmployee({
          teamAgentId,
          name: trimmedName,
          ...(form.roleTitle.trim() ? { roleTitle: form.roleTitle.trim() } : {}),
          ...(defaultTarget ? { defaultTarget } : {}),
          ...(form.permissionMode ? { permissionMode: form.permissionMode } : {}),
        });
        if (!isMountedRef.current) return;
        setEmployees((prev) => [...prev, created]);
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
  }, [form, saving, teamAgentId]);

  const handleConfirmDelete = useCallback(async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    setDeleteTarget(null);
    try {
      await deleteEmployee(target.id);
      if (!isMountedRef.current) return;
      setEmployees((prev) => prev.filter((item) => item.id !== target.id));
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

  const providerSelectOptions = useMemo<SelectOption[]>(
    () => [
      { value: '', label: t('agentSettings.employees.inheritTeam') },
      ...providers.map((provider) => ({ value: provider.id, label: provider.name })),
    ],
    [providers, t],
  );

  const effortSelectOptions = useMemo<SelectOption[]>(
    () => EFFORT_OPTIONS.map((opt) => ({
      value: opt.value,
      label: 'labelKey' in opt ? t(opt.labelKey) : opt.label,
    })),
    [t],
  );

  if (!project) {
    return (
      <div className="flex items-center justify-center py-12">
        <span className="text-sm text-[var(--ink-subtle)]">{t('agentSettings.general.missingWorkspace')}</span>
      </div>
    );
  }

  return (
    <div className="h-full overflow-auto px-8 py-6">
      <div className="mx-auto max-w-3xl space-y-5 pb-8">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <TeamIcon className="h-5 w-5 text-[var(--ink-muted)]" />
            <h3 className="text-base font-medium text-[var(--ink)]">{t('agentSettings.employees.title')}</h3>
            <span className="rounded-full bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)]">
              {employees.length}
            </span>
          </div>
          <button
            type="button"
            onClick={openCreateForm}
            disabled={formOpen}
            className="flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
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
                  className="h-9 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
              </label>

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

              <div className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.runtime')}
                </span>
                <CustomSelect
                  value={form.runtime}
                  options={runtimeSelectOptions}
                  onChange={(value) => setForm((prev) => ({ ...prev, runtime: value }))}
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

              <div className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.employees.providerLabel')}
                </span>
                <CustomSelect
                  value={form.providerId}
                  options={providerSelectOptions}
                  onChange={(value) => setForm((prev) => ({ ...prev, providerId: value }))}
                  disabled={saving}
                  ariaLabel={t('agentSettings.employees.providerLabel')}
                  className="w-full"
                />
              </div>

              <label className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.model')}
                </span>
                <input
                  type="text"
                  list="employee-model-suggestions"
                  value={form.model}
                  onChange={(e) => setForm((prev) => ({ ...prev, model: e.target.value }))}
                  placeholder={t('agentSettings.employees.inheritTeam')}
                  disabled={saving}
                  className="h-9 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
                {selectedProvider?.models && selectedProvider.models.length > 0 && (
                  <datalist id="employee-model-suggestions">
                    {selectedProvider.models.map((item) => (
                      <option key={item.model} value={item.model} />
                    ))}
                  </datalist>
                )}
              </label>

              <div className="block">
                <span className="mb-1 block text-xs font-medium text-[var(--ink-muted)]">
                  {t('agentSettings.basics.reasoningEffort')}
                </span>
                <CustomSelect
                  value={form.reasoningEffort}
                  options={effortSelectOptions}
                  onChange={(value) => setForm((prev) => ({ ...prev, reasoningEffort: value }))}
                  disabled={saving}
                  ariaLabel={t('agentSettings.basics.reasoningEffort')}
                  className="w-full"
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
                disabled={saving || !form.name.trim()}
                className="flex items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
              >
                {saving ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <SaveIcon className="h-3.5 w-3.5" />}
                <span>{t('agentSettings.common.save')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Roster List */}
        {loading ? (
          <div className="flex h-32 items-center justify-center">
            <LoaderIcon className="h-5 w-5 animate-spin text-[var(--ink-muted)]" />
          </div>
        ) : employees.length === 0 ? (
          <div className="flex h-36 items-center justify-center rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] text-sm text-[var(--ink-subtle)]">
            {t('agentSettings.employees.empty')}
          </div>
        ) : (
          <div className="space-y-2.5">
            {employees.map((emp) => {
              const runtimeLabel = emp.defaultTarget?.runtime ? formatRuntimeLabel(emp.defaultTarget.runtime) : '';
              const modelSummary = [runtimeLabel, emp.defaultTarget?.model, emp.defaultTarget?.reasoningEffort]
                .filter(Boolean)
                .join(' · ');
              const permissionLabel = emp.permissionMode === 'plan' || emp.permissionMode === 'auto' || emp.permissionMode === 'smartAuto' || emp.permissionMode === 'fullAgency'
                ? t(`agentSettings.permission.${emp.permissionMode}`)
                : emp.permissionMode || t('agentSettings.employees.inheritTeam');

              return (
                <div
                  key={emp.id}
                  data-employee-row={emp.id}
                  className="flex items-center justify-between gap-4 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-3.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-semibold text-[var(--ink)]">{emp.name}</span>
                      {emp.roleTitle && (
                        <span className="shrink-0 rounded-full bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent)]">
                          {emp.roleTitle}
                        </span>
                      )}
                    </div>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                      <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5">
                        {modelSummary || t('agentSettings.employees.inheritTeam')}
                      </span>
                      <span className="rounded-md bg-[var(--paper-inset)] px-2 py-0.5">
                        {permissionLabel}
                      </span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => openEditForm(emp)}
                      aria-label={`${t('agentSettings.common.edit')} ${emp.name}`}
                      className="rounded-lg p-2 text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                    >
                      <EditIcon className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeleteTarget(emp)}
                      aria-label={`${t('agentSettings.common.delete')} ${emp.name}`}
                      className="rounded-lg p-2 text-[var(--ink-muted)] transition-colors hover:bg-[var(--error-bg)] hover:text-[var(--error)]"
                    >
                      <TrashIcon className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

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
