import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { CloseIcon } from '@/components/icons';
import CustomSelect from '@/components/CustomSelect';
import { isProviderAvailable } from '@/config/configService';
import type { EmployeeDefaultTarget } from '@/config/services/employeeService';
import { CODEX_SUBSCRIPTION_PROVIDER_ID } from '@/config/types';
import type { TemplatePermissionMode } from '@/features/team-templates/builtinTemplates';
import { useConfig } from '@/hooks/useConfig';
import { filterVisibleProvidersForModelMenu } from '@/utils/antigravityCatalog';
import { Z_CLASS } from '@/utils/zLayers';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import type { RuntimeType } from '../../../shared/types/runtime';

export type MemberPermissionChoice = Extract<TemplatePermissionMode, 'full_access' | 'ask'>;

export interface CreateTeamMemberSubmitPayload {
  name: string;
  roleTitle?: string;
  defaultTarget?: EmployeeDefaultTarget;
  permissionMode: MemberPermissionChoice;
}

export interface CreateTeamMemberModalProps {
  open: boolean;
  teamName: string;
  onClose: () => void;
  onSubmit: (payload: CreateTeamMemberSubmitPayload) => Promise<void> | void;
}

interface ModelOptionItem {
  id: string;
  label: string;
  isGlobal: boolean;
  runtime?: RuntimeType;
  providerId?: string;
  model?: string;
}

const ROLE_PRESETS = ['执行智能体', '独立复核', '原型设计', '自定义'] as const;
type RolePreset = (typeof ROLE_PRESETS)[number];

/** Infer the canonical runtime for a provider ID selected in the modal. */
export function resolveRuntimeForProviderId(providerId: string | undefined): RuntimeType {
  const normalized = providerId?.trim() ?? '';
  if (normalized === ANTIGRAVITY_CLI_PROVIDER_ID) return 'antigravity';
  if (normalized === CLAUDE_CODE_CLI_PROVIDER_ID) return 'claude-code';
  if (normalized === CODEX_SUBSCRIPTION_PROVIDER_ID || normalized === SYSTEM_CODEX_PROVIDER_ID) {
    return 'codex';
  }
  return 'builtin';
}

/** Normalize string rejections (Tauri invoke), Error instances, and object errors. */
export function extractCreateMemberErrorMessage(error: unknown): string {
  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message.trim();
    }
    if (typeof record.error === 'string' && record.error.trim()) {
      return record.error.trim();
    }
  }
  return '创建成员失败，请稍后重试';
}

export function CreateTeamMemberModal({
  open,
  teamName,
  onClose,
  onSubmit,
}: CreateTeamMemberModalProps) {
  const configContext = useConfig();
  const config = configContext.config;
  const providers = useMemo(() => configContext.providers ?? [], [configContext.providers]);
  const apiKeys = configContext.apiKeys;
  const providerVerifyStatus = configContext.providerVerifyStatus;

  const [name, setName] = useState('');
  const [rolePreset, setRolePreset] = useState<RolePreset>('执行智能体');
  const [customRole, setCustomRole] = useState('');
  const [selectedModelId, setSelectedModelId] = useState('global');
  const [permissionMode, setPermissionMode] = useState<MemberPermissionChoice>('full_access');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submittingRef = useRef(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const customRoleInputRef = useRef<HTMLInputElement | null>(null);

  const visibleProviders = useMemo(
    () =>
      filterVisibleProvidersForModelMenu(
        providers.filter(
          (provider) =>
            provider.models.length > 0
            && (!apiKeys || isProviderAvailable(provider, apiKeys, providerVerifyStatus ?? {})),
        ),
      ),
    [apiKeys, providerVerifyStatus, providers],
  );

  const modelOptions = useMemo<ModelOptionItem[]>(() => {
    const globalProviderId =
      config.defaultModelSelection?.providerId
      ?? config.defaultProviderId
      ?? visibleProviders[0]?.id;
    const globalProvider =
      visibleProviders.find((p) => p.id === globalProviderId)
      ?? providers.find((p) => p.id === globalProviderId)
      ?? visibleProviders[0];
    const globalModelId =
      config.defaultModelSelection?.model
      ?? globalProvider?.models[0]?.model;
    const globalModelRecord = globalProvider?.models.find((m) => m.model === globalModelId);
    const globalLabel = globalModelRecord?.modelName || globalModelId;

    const options: ModelOptionItem[] = [
      {
        id: 'global',
        label: globalLabel ? `全局默认 · ${globalLabel}` : '全局默认',
        isGlobal: true,
        runtime: globalProvider ? resolveRuntimeForProviderId(globalProvider.id) : undefined,
        providerId: globalProvider?.id,
        model: globalModelId,
      },
    ];

    for (const provider of visibleProviders) {
      const runtime = resolveRuntimeForProviderId(provider.id);
      for (const m of provider.models) {
        const displayName = m.modelName || m.model;
        options.push({
          id: `${provider.id}::${m.model}`,
          label: `${provider.name} · ${displayName}`,
          isGlobal: false,
          runtime,
          providerId: provider.id,
          model: m.model,
        });
      }
    }

    return options;
  }, [config.defaultModelSelection, config.defaultProviderId, providers, visibleProviders]);

  // Auto-focus member name input when modal opens.
  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => {
      nameInputRef.current?.focus();
    }, 10);
    return () => window.clearTimeout(timer);
  }, [open]);

  // Close on Escape key while open.
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submittingRef.current) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, open]);

  if (!open) return null;

  const selectedOption = modelOptions.find((opt) => opt.id === selectedModelId) ?? modelOptions[0];

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submittingRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setErrorMessage('请输入成员名称');
      nameInputRef.current?.focus();
      return;
    }

    const resolvedRole = rolePreset === '自定义'
      ? (customRole.trim() || undefined)
      : rolePreset;

    const defaultTarget: EmployeeDefaultTarget | undefined =
      selectedOption && !selectedOption.isGlobal
        ? {
            runtime: selectedOption.runtime ?? resolveRuntimeForProviderId(selectedOption.providerId),
            ...(selectedOption.providerId ? { providerId: selectedOption.providerId } : {}),
            ...(selectedOption.model ? { model: selectedOption.model } : {}),
          }
        : undefined;

    submittingRef.current = true;
    setErrorMessage(null);
    setSubmitting(true);
    try {
      await onSubmit({
        name: trimmedName,
        roleTitle: resolvedRole,
        defaultTarget,
        permissionMode,
      });
    } catch (error) {
      setErrorMessage(extractCreateMemberErrorMessage(error));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  return createPortal(
    <div
      className={`fixed inset-0 ${Z_CLASS.confirmDialog} flex items-center justify-center bg-black/35 p-6 backdrop-blur-[2px]`}
      role="dialog"
      aria-modal="true"
      aria-labelledby="create-team-member-modal-title"
      data-create-team-member-modal
      onClick={(event) => {
        if (event.target === event.currentTarget && !submittingRef.current) {
          onClose();
        }
      }}
    >
      <form
        onSubmit={(event) => { void handleSubmit(event); }}
        noValidate
        className="flex w-full max-w-[440px] flex-col gap-3.5 rounded-xl [--theme-radius-lg:var(--theme-radius-md)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] px-5 pb-4 pt-5 shadow-[var(--shadow-xl)]"
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2
              id="create-team-member-modal-title"
              className="text-lg font-semibold text-[var(--ink)]"
            >
              新建团队成员
            </h2>
            <div className="mt-1.5 inline-flex max-w-full items-center rounded-lg bg-[var(--paper-inset)] px-2.5 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
              <span className="truncate">所属团队：{teamName}</span>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            <CloseIcon className="h-3.5 w-3.5" />
          </button>
        </div>

        <div className="flex flex-col gap-1.5">
          <label
            htmlFor="create-team-member-name"
            className="text-xs font-semibold text-[var(--ink-secondary)]"
          >
            成员名称<span className="ml-0.5 text-[var(--accent)]">*</span>
          </label>
          <input
            ref={nameInputRef}
            id="create-team-member-name"
            type="text"
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              if (errorMessage) setErrorMessage(null);
            }}
            placeholder="例如：美杜莎、前端专员"
            autoComplete="off"
            disabled={submitting}
            className="h-9 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none transition-colors focus:border-[var(--accent)] disabled:opacity-60"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold text-[var(--ink-secondary)]">角色定位</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="角色定位">
            {ROLE_PRESETS.map((preset) => {
              const selected = rolePreset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  disabled={submitting}
                  aria-pressed={selected}
                  onClick={() => {
                    setRolePreset(preset);
                    if (preset === '自定义') {
                      window.setTimeout(() => customRoleInputRef.current?.focus(), 0);
                    }
                  }}
                  className={`rounded-lg border px-3 py-1 text-xs transition-colors ${
                    selected
                      ? 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                      : 'border-[var(--line)] bg-[var(--paper)] font-medium text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
                  }`}
                >
                  {preset}
                </button>
              );
            })}
          </div>
          {rolePreset === '自定义' && (
            <input
              ref={customRoleInputRef}
              type="text"
              value={customRole}
              onChange={(event) => setCustomRole(event.target.value)}
              placeholder="输入自定义角色定位…"
              autoComplete="off"
              disabled={submitting}
              className="mt-1 h-9 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3 text-sm text-[var(--ink)] outline-none transition-colors focus:border-[var(--accent)] disabled:opacity-60"
            />
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-[var(--ink-secondary)]">
              执行模型
            </span>
            {selectedOption?.isGlobal && (
              <span className="rounded-lg bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)]">
                全局默认
              </span>
            )}
          </div>
          <CustomSelect
            value={selectedModelId}
            options={modelOptions.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
            onChange={setSelectedModelId}
            disabled={submitting}
            ariaLabel="执行模型"
            className="w-full"
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-xs font-semibold text-[var(--ink-secondary)]">权限模式</span>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="权限模式">
            <button
              type="button"
              disabled={submitting}
              aria-pressed={permissionMode === 'full_access'}
              onClick={() => setPermissionMode('full_access')}
              className={`rounded-lg border px-3 py-1 text-xs transition-colors ${
                permissionMode === 'full_access'
                  ? 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                  : 'border-[var(--line)] bg-[var(--paper)] font-medium text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
              }`}
            >
              完全自主
            </button>
            <button
              type="button"
              disabled={submitting}
              aria-pressed={permissionMode === 'ask'}
              onClick={() => setPermissionMode('ask')}
              className={`rounded-lg border px-3 py-1 text-xs transition-colors ${
                permissionMode === 'ask'
                  ? 'border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] font-semibold text-[var(--accent)]'
                  : 'border-[var(--line)] bg-[var(--paper)] font-medium text-[var(--ink-secondary)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
              }`}
            >
              重要操作需确认
            </button>
          </div>
        </div>

        {errorMessage && (
          <p role="alert" className="text-xs text-[var(--error)]">
            {errorMessage}
          </p>
        )}

        <div className="mt-1 flex items-center justify-end gap-2 border-t border-[var(--line)] pt-3">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="h-9 rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] px-3.5 text-sm font-medium text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={submitting}
            className="h-9 rounded-lg bg-[var(--button-dark-bg)] px-4.5 text-sm font-semibold text-[var(--button-dark-text)] transition-opacity hover:opacity-90 disabled:opacity-50"
          >
            {submitting ? '创建中…' : '创建并对话'}
          </button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
