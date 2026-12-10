/**
 * Step 2 configuration view for built-in AgenTeam templates (Req #48 / #65).
 *
 * Minimalist single-row aligned layout: team name + optional working directory,
 * unified agent table with fixed-width reasoning-effort & permission selectors,
 * collapsible per-agent IDENTITY.md editor, compact 2-column Chatbot + Team
 * Prompts bar, and clean footer actions.
 */

import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import CustomSelect, { type SelectOption } from '@/components/CustomSelect';
import {
  ChatModelPickerPopover,
  formatReasoningEffortLabel,
  type ModelPickerGroup,
} from '@/components/chat-input/ChatModelPickerPopover';
import {
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  DocumentIcon,
  EditIcon,
  FolderOpenIcon,
  LoaderIcon,
  MessageCircleIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { Popover } from '@/components/ui/Popover';
import { isProviderAvailable } from '@/config/configService';
import { CODEX_SUBSCRIPTION_PROVIDER_ID, type Provider, type ProviderVerifyStatus } from '@/config/types';
import { REASONING_EFFORT_DEFAULT } from '../../../shared/reasoningEffort';
import {
  reconcileReasoningEffortForChoices,
  resolveProviderModelEffortConfig,
  resolveRuntimeModelEffortConfig,
  resolveSelectedModelEffortConfig,
} from '@/utils/modelPickerEffort';
import {
  ANTIGRAVITY_INSTALL_DOCS_URL,
  filterVisibleProvidersForModelMenu,
  findAntigravityRuntimeModel,
  normalizeAntigravityRuntimeModels,
} from '@/utils/antigravityCatalog';
import type { AntigravityReadinessState } from '../../../shared/antigravityModels';
import {
  findRuntimeModel,
  resolveAntigravityModelDisplayName,
  resolveProviderModelDisplayName,
  resolveRuntimeModelDisplayName,
} from '@/utils/modelDisplayName';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { openExternal } from '@/utils/openExternal';
import { shortenPathForDisplay } from '@/utils/pathDetection';
import {
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
  SYSTEM_CODEX_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import {
  CC_MODELS,
  type RuntimeDetections,
  type RuntimeModelInfo,
} from '../../../shared/types/runtime';
import {
  applyTemplateDomainMode,
  TEMPLATE_DOMAIN_MODES,
  TEMPLATE_PERMISSION_MODES,
  type BuiltinTeamTemplate,
  type TemplateDomainMode,
  type TemplateMemberDraft,
  type TemplatePermissionMode,
  type TemplateReasoningEffort,
} from './builtinTemplates';
import {
  formatImPlatformLabel,
  type BindableImBotCandidate,
} from './templateProvisioner';

export type TemplateImBindingSelection =
  | { kind: 'none' }
  | { kind: 'existing'; candidate: BindableImBotCandidate }
  | { kind: 'wizard' };

export interface TemplateConfigDraft {
  templateId: BuiltinTeamTemplate['id'];
  domainMode: TemplateDomainMode;
  teamName: string;
  linkedWorkDir: string;
  members: TemplateMemberDraft[];
  imBinding: TemplateImBindingSelection;
  teamMd: string;
  soulMd: string;
  memoryMd: string;
}

export interface TemplateAntigravityCatalog {
  readiness: AntigravityReadinessState;
  models: RuntimeModelInfo[];
  loading: boolean;
  error: boolean;
  onRetry?: () => void;
  onLogin?: () => void;
  onUpdate?: () => void;
}

export interface TemplateExternalCliCatalog {
  models: RuntimeModelInfo[];
  loading: boolean;
  error: boolean;
  onRetry?: () => void;
}

interface TemplateConfigViewProps {
  template: BuiltinTeamTemplate;
  draft: TemplateConfigDraft;
  duplicateName: boolean;
  canCreate: boolean;
  creating: boolean;
  error: string | null;
  providers: readonly Provider[];
  apiKeys: Record<string, string>;
  verifyStatus: Record<string, ProviderVerifyStatus>;
  runtimeDetections?: RuntimeDetections;
  antigravityCatalog?: TemplateAntigravityCatalog;
  codexCliCatalog?: TemplateExternalCliCatalog;
  imBotCandidates: readonly BindableImBotCandidate[];
  onChangeDraft: (updater: (prev: TemplateConfigDraft) => TemplateConfigDraft) => void;
  onAddMember: () => void;
  onRemoveMember: (localId: string) => void;
  onPickWorkDir: () => void;
  onBack: () => void;
  onClose: () => void;
  onCreate: () => void;
  onChildPopoverOpenChange?: (open: boolean) => void;
}

const PERMISSION_LABEL_KEYS: Record<TemplatePermissionMode, string> = {
  plan: 'newAgentPanel.agenteamTemplates.config.permissionPlan',
  ask: 'newAgentPanel.agenteamTemplates.config.permissionAsk',
  auto: 'newAgentPanel.agenteamTemplates.config.permissionAuto',
  full_access: 'newAgentPanel.agenteamTemplates.config.permissionFullAccess',
};

const DOMAIN_MODE_LABEL_KEYS: Record<TemplateDomainMode, string> = {
  general: 'newAgentPanel.agenteamTemplates.config.domainGeneral',
  coding: 'newAgentPanel.agenteamTemplates.config.domainCoding',
};

const CLAUDE_CODE_SELECTABLE_MODELS = CC_MODELS.filter((m) => m.value.trim().length > 0);

function MemberModelPicker({
  member,
  availableProviders,
  runtimeDetections,
  antigravityCatalog,
  codexCliCatalog,
  disabled,
  onSelect,
  onReasoningEffortChange,
  onOpenChange,
}: {
  member: TemplateMemberDraft;
  availableProviders: readonly Provider[];
  runtimeDetections?: RuntimeDetections;
  antigravityCatalog?: TemplateAntigravityCatalog;
  codexCliCatalog?: TemplateExternalCliCatalog;
  disabled: boolean;
  onSelect: (selection: {
    runtime: string;
    providerId: string;
    model: string;
    effortChoices: readonly string[] | null;
    defaultReasoningEffort?: string;
  }) => void;
  onReasoningEffortChange: (effort: TemplateReasoningEffort) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation('launcher');
  const { t: tChat } = useTranslation('chat');
  const [open, setOpenState] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };

  const normalizedAgyModels = useMemo(
    () => normalizeAntigravityRuntimeModels(antigravityCatalog?.models ?? []),
    [antigravityCatalog?.models],
  );
  const codexCliModels = useMemo(
    () => codexCliCatalog?.models ?? [],
    [codexCliCatalog?.models],
  );

  const isAntigravityMember =
    member.runtime === 'antigravity' || member.providerId === ANTIGRAVITY_CLI_PROVIDER_ID;
  const isClaudeCodeMember =
    member.runtime === 'claude-code' || member.providerId === CLAUDE_CODE_CLI_PROVIDER_ID;
  const isSystemCodexMember =
    member.providerId === SYSTEM_CODEX_PROVIDER_ID
    || (member.runtime === 'codex' && !availableProviders.some((p) => p.id === member.providerId));

  const selectedProvider = availableProviders.find((p) => p.id === member.providerId);
  const displayName = useMemo(() => {
    if (!member.model) {
      return t('newAgentPanel.agenteamTemplates.config.defaultModel');
    }
    if (isAntigravityMember) {
      return resolveAntigravityModelDisplayName(normalizedAgyModels, member.model, member.model);
    }
    if (isClaudeCodeMember) {
      return resolveRuntimeModelDisplayName(
        CLAUDE_CODE_SELECTABLE_MODELS,
        member.model,
        member.model,
        'claude-code',
      );
    }
    if (isSystemCodexMember) {
      return resolveRuntimeModelDisplayName(codexCliModels, member.model, member.model, 'codex');
    }
    if (selectedProvider) {
      return resolveProviderModelDisplayName(selectedProvider, member.model, member.model);
    }
    return member.model;
  }, [
    codexCliModels,
    isAntigravityMember,
    isClaudeCodeMember,
    isSystemCodexMember,
    member.model,
    normalizedAgyModels,
    selectedProvider,
    t,
  ]);

  const groups = useMemo<ModelPickerGroup[]>(() => {
    const list: ModelPickerGroup[] = availableProviders.map((provider) => {
      const runtime = isRuntimeBackedProvider(provider) ? 'codex' : 'builtin';
      const iconVendorHint =
        provider.id === CODEX_SUBSCRIPTION_PROVIDER_ID
          ? 'openai'
          : (provider.models[0]?.model || provider.vendor || provider.id);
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
            defaultReasoningEffort: effort.defaultReasoningEffort,
            effortDescriptions: effort.effortDescriptions,
            select: () => {
              onSelect({
                runtime,
                providerId: provider.id,
                model: m.model,
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
              });
              setOpen(false);
            },
          };
        }),
      };
    });

    if (antigravityCatalog && antigravityCatalog.readiness !== 'not_installed') {
      if (antigravityCatalog.readiness === 'protocol_outdated') {
        list.push({
          id: ANTIGRAVITY_CLI_PROVIDER_ID,
          name: 'Antigravity',
          iconVendorHint: 'antigravity',
          hasWarning: true,
          models: [],
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
              <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--warning)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {tChat('input.antigravityStatus.needsUpdate')}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  if (antigravityCatalog.onUpdate) {
                    antigravityCatalog.onUpdate();
                  } else {
                    void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
                  }
                }}
                className="rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2 py-0.5 text-xs font-medium text-[var(--ink)] transition-colors hover:bg-[var(--hover-bg)]"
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
          badge: (
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" aria-hidden="true" />
          ),
          notice: (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs" role="status">
              <span className="inline-flex items-center gap-1.5 text-[var(--ink-muted)]">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" aria-hidden="true" />
                {tChat('input.antigravityStatus.notLoggedIn')}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setOpen(false);
                  if (antigravityCatalog.onLogin) {
                    antigravityCatalog.onLogin();
                  } else {
                    void openExternal(ANTIGRAVITY_INSTALL_DOCS_URL);
                  }
                }}
                className="shrink-0 rounded-md bg-[var(--button-primary-bg)] px-2.5 py-0.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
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
              {antigravityCatalog.onRetry && (
                <button
                  type="button"
                  className="shrink-0 text-[var(--accent)] hover:underline"
                  onClick={(e) => {
                    e.stopPropagation();
                    antigravityCatalog.onRetry?.();
                  }}
                >
                  {tChat('input.refreshModelCatalog')}
                </button>
              )}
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
                onSelect({
                  runtime: 'antigravity',
                  providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
                  model: model.value,
                  effortChoices: effort.effortChoices,
                  defaultReasoningEffort: effort.defaultReasoningEffort,
                });
                setOpen(false);
              },
            };
          }),
        });
      }
    }

    if (runtimeDetections?.['claude-code']?.installed) {
      list.push({
        id: CLAUDE_CODE_CLI_PROVIDER_ID,
        name: 'Claude Code',
        iconVendorHint: 'claude',
        models: CLAUDE_CODE_SELECTABLE_MODELS.map((model) => {
          const effort = resolveRuntimeModelEffortConfig('claude-code', model);
          return {
            id: model.value,
            name: model.displayName,
            groupId: CLAUDE_CODE_CLI_PROVIDER_ID,
            groupName: 'Claude Code',
            effortChoices: effort.effortChoices,
            defaultReasoningEffort: effort.defaultReasoningEffort,
            effortDescriptions: effort.effortDescriptions,
            select: () => {
              onSelect({
                runtime: 'claude-code',
                providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
                model: model.value,
                effortChoices: effort.effortChoices,
                defaultReasoningEffort: effort.defaultReasoningEffort,
              });
              setOpen(false);
            },
          };
        }),
      });
    }

    const hasManagedCodex = availableProviders.some((p) => isRuntimeBackedProvider(p));
    if (runtimeDetections?.codex?.installed && !hasManagedCodex && codexCliCatalog) {
      const codexLoading = codexCliCatalog.loading && codexCliModels.length === 0;
      const codexError = codexCliCatalog.error && codexCliModels.length === 0;
      if (codexCliModels.length > 0 || codexLoading || codexError) {
        list.push({
          id: SYSTEM_CODEX_PROVIDER_ID,
          name: 'Codex CLI',
          iconVendorHint: 'openai',
          hasWarning: Boolean(codexError),
          notice: codexError ? (
            <div className="flex items-center justify-between gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]" role="status">
              <span>{tChat('input.runtimeModelCatalogFailed')}</span>
              {codexCliCatalog.onRetry && (
                <button
                  type="button"
                  className="shrink-0 text-[var(--accent)] hover:underline"
                  onClick={(e) => {
                    e.stopPropagation();
                    codexCliCatalog.onRetry?.();
                  }}
                >
                  {tChat('input.refreshModelCatalog')}
                </button>
              )}
            </div>
          ) : codexLoading ? (
            <div role="status" className="flex items-center gap-2 px-2 py-1.5 text-xs text-[var(--ink-muted)]">
              <LoaderIcon aria-hidden="true" className="h-3.5 w-3.5 animate-spin" />
              {tChat('input.modelCatalogLoading')}
            </div>
          ) : undefined,
          models: codexCliModels.map((model) => {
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
                onSelect({
                  runtime: 'codex',
                  providerId: SYSTEM_CODEX_PROVIDER_ID,
                  model: model.value,
                  effortChoices: effort.effortChoices,
                  defaultReasoningEffort: effort.defaultReasoningEffort,
                });
                setOpen(false);
              },
            };
          }),
        });
      }
    }

    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setOpen only toggles local state
  }, [
    antigravityCatalog,
    availableProviders,
    codexCliCatalog,
    codexCliModels,
    normalizedAgyModels,
    onSelect,
    runtimeDetections,
    tChat,
  ]);

  const selectedGroupId = isAntigravityMember
    ? ANTIGRAVITY_CLI_PROVIDER_ID
    : isClaudeCodeMember
      ? CLAUDE_CODE_CLI_PROVIDER_ID
      : isSystemCodexMember
        ? SYSTEM_CODEX_PROVIDER_ID
        : member.providerId || undefined;

  const selectedModelId = isAntigravityMember
    ? findAntigravityRuntimeModel(normalizedAgyModels, member.model)?.value ?? (member.model || undefined)
    : isClaudeCodeMember
      ? findRuntimeModel(CLAUDE_CODE_SELECTABLE_MODELS, member.model, 'claude-code')?.value ?? (member.model || undefined)
      : isSystemCodexMember
        ? findRuntimeModel(codexCliModels, member.model, 'codex')?.value ?? (member.model || undefined)
        : member.model || undefined;

  const activeEffortConfig = useMemo(
    () => resolveSelectedModelEffortConfig({
      runtime: member.runtime,
      providerId: member.providerId,
      model: member.model,
      availableProviders,
      normalizedAgyModels,
      claudeCodeModels: CLAUDE_CODE_SELECTABLE_MODELS,
      codexCliModels,
    }),
    [
      availableProviders,
      codexCliModels,
      member.model,
      member.providerId,
      member.runtime,
      normalizedAgyModels,
    ],
  );

  const hasActiveEffort = Boolean(
    activeEffortConfig.effortChoices && activeEffortConfig.effortChoices.length > 0,
  );
  const effectiveEffort = member.reasoningEffort || REASONING_EFFORT_DEFAULT;
  const effortLabel = hasActiveEffort
    ? formatReasoningEffortLabel(effectiveEffort, tChat)
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open)}
        aria-label={t('newAgentPanel.agenteamTemplates.config.modelAria', { name: member.name })}
        data-template-member-model-trigger={member.localId}
        className={`flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-[var(--line)] px-2.5 text-left text-xs transition-colors hover:border-[var(--ink-subtle)] disabled:cursor-not-allowed disabled:opacity-60 ${
          open ? 'bg-[var(--hover-bg)]' : 'bg-[var(--paper-elevated)] hover:bg-[var(--hover-bg)]'
        }`}
      >
        {member.model ? (
          <ModelVendorIcon modelId={member.model} modelName={displayName} className="h-3.5 w-3.5 shrink-0" />
        ) : null}
        <span className={`min-w-0 flex-1 truncate ${member.model ? 'font-medium text-[var(--ink)]' : 'text-[var(--ink-muted)]'}`}>
          {displayName}
        </span>
        {effortLabel && (
          <span className="shrink-0 text-xs text-[var(--ink-muted)]" data-template-member-effort-badge={member.localId}>
            {effortLabel}
          </span>
        )}
        <ChevronDownIcon className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <ChatModelPickerPopover
        open={open && !disabled}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        placement="bottom-start"
        groups={groups}
        selectedGroupId={selectedGroupId}
        selectedModelId={selectedModelId}
        reasoningEffort={effectiveEffort}
        onReasoningEffortChange={(effort) => {
          onReasoningEffortChange(effort);
        }}
        activeEffortChoices={activeEffortConfig.effortChoices}
        activeDefaultReasoningEffort={activeEffortConfig.defaultReasoningEffort}
        activeEffortDescriptions={activeEffortConfig.effortDescriptions}
        activeModelDisplayName={displayName}
      />
    </>
  );
}

export default function TemplateConfigView({
  template,
  draft,
  duplicateName,
  canCreate,
  creating,
  error,
  providers,
  apiKeys,
  verifyStatus,
  runtimeDetections,
  antigravityCatalog,
  codexCliCatalog,
  imBotCandidates,
  onChangeDraft,
  onAddMember,
  onRemoveMember,
  onPickWorkDir,
  onBack,
  onClose,
  onCreate,
  onChildPopoverOpenChange,
}: TemplateConfigViewProps) {
  const { t, i18n } = useTranslation('launcher');
  const [expandedIdentityIds, setExpandedIdentityIds] = useState<Record<string, boolean>>({});
  const [workflowOpen, setWorkflowOpen] = useState(false);
  const [workflowTab, setWorkflowTab] = useState<'team' | 'soul'>('team');
  const [imMenuOpen, setImMenuOpen] = useState(false);
  const imButtonRef = useRef<HTMLButtonElement>(null);

  const availableProviders = useMemo(
    () => filterVisibleProvidersForModelMenu(
      providers.filter((provider) => isProviderAvailable(provider, apiKeys, verifyStatus) && provider.models.length > 0),
    ),
    [apiKeys, providers, verifyStatus],
  );

  const permissionOptions = useMemo<SelectOption[]>(
    () => TEMPLATE_PERMISSION_MODES.map((mode) => ({
      value: mode,
      label: t(PERMISSION_LABEL_KEYS[mode]),
    })),
    [t],
  );

  const updateMember = (localId: string, patch: Partial<TemplateMemberDraft>) => {
    onChangeDraft((prev) => ({
      ...prev,
      members: prev.members.map((item) => (item.localId === localId ? { ...item, ...patch } : item)),
    }));
  };

  const handleDomainModeChange = (nextMode: TemplateDomainMode) => {
    if (nextMode === draft.domainMode) return;
    onChangeDraft((prev) => ({
      ...prev,
      ...applyTemplateDomainMode(prev, template, nextMode, i18n.language),
    }));
  };

  const toggleImMenu = (next: boolean) => {
    setImMenuOpen(next);
    onChildPopoverOpenChange?.(next);
  };

  const handleSelectExistingBot = (candidate: BindableImBotCandidate) => {
    onChangeDraft((prev) => ({
      ...prev,
      imBinding: { kind: 'existing', candidate },
    }));
    toggleImMenu(false);
  };

  const handleSelectWizard = () => {
    onChangeDraft((prev) => ({
      ...prev,
      imBinding: { kind: 'wizard' },
    }));
    toggleImMenu(false);
  };

  const handleClearImBinding = () => {
    onChangeDraft((prev) => ({
      ...prev,
      imBinding: { kind: 'none' },
    }));
    toggleImMenu(false);
  };

  const hasImBinding = draft.imBinding.kind !== 'none';
  const imStatusLabel = draft.imBinding.kind === 'existing'
    ? t('newAgentPanel.agenteamTemplates.config.imBoundSummary', {
      bot: `${formatImPlatformLabel(draft.imBinding.candidate.channel, i18n.language)} · ${draft.imBinding.candidate.displayName}`,
    })
    : draft.imBinding.kind === 'wizard'
      ? t('newAgentPanel.agenteamTemplates.config.imWizardPending')
      : t('newAgentPanel.agenteamTemplates.config.imUnbound');

  return (
    <>
      {/* Header */}
      <div className="flex shrink-0 items-center gap-2 border-b border-[var(--line)] py-3 pl-3 pr-3">
        <button
          type="button"
          onClick={onBack}
          disabled={creating}
          aria-label={t('newAgentPanel.back')}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
        >
          <ChevronLeftIcon className="h-4 w-4" />
        </button>
        <h2 className="min-w-0 flex-1 truncate text-base font-semibold text-[var(--ink)]">
          {t(template.nameKey)}
        </h2>
        <button
          type="button"
          onClick={onClose}
          disabled={creating}
          aria-label={t('newAgentPanel.close')}
          className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)] disabled:opacity-50"
        >
          <CloseIcon className="h-4 w-4" />
        </button>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-6 py-4" data-template-config-view>
        {/* Domain mode: 通用 / 编程 */}
        <div className="flex items-center">
          <div
            role="tablist"
            aria-label={t('newAgentPanel.agenteamTemplates.config.domainModeAria')}
            className="inline-flex rounded-full border border-[var(--line)] bg-[var(--paper-inset)] p-0.5"
          >
            {TEMPLATE_DOMAIN_MODES.map((mode) => {
              const active = draft.domainMode === mode;
              return (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={creating}
                  onClick={() => handleDomainModeChange(mode)}
                  data-template-domain-mode={mode}
                  className={`rounded-full px-3 py-1 text-xs font-medium transition-colors disabled:opacity-50 ${
                    active
                      ? 'bg-[var(--paper-elevated)] text-[var(--ink)] shadow-sm'
                      : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                  }`}
                >
                  {t(DOMAIN_MODE_LABEL_KEYS[mode])}
                </button>
              );
            })}
          </div>
        </div>

        {/* Basic Info: Team Name + Working Directory */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label htmlFor="template-team-name" className="mb-1.5 block text-xs font-medium text-[var(--ink-muted)]">
              {t('newAgentPanel.team.nameLabel')}
            </label>
            <input
              id="template-team-name"
              type="text"
              autoFocus
              value={draft.teamName}
              disabled={creating}
              aria-invalid={duplicateName ? true : undefined}
              onChange={(event) => onChangeDraft((prev) => ({ ...prev, teamName: event.target.value }))}
              onKeyDown={(event) => {
                if (isImeComposingEvent(event)) return;
                if (event.key === 'Enter' && canCreate && !creating) {
                  event.preventDefault();
                  onCreate();
                }
              }}
              placeholder={t('newAgentPanel.team.namePlaceholder')}
              spellCheck={false}
              className={`h-9 w-full rounded-xl border bg-[var(--paper)] px-3 text-sm font-medium text-[var(--ink)] outline-none transition-colors placeholder:font-normal placeholder:text-[var(--ink-subtle)] ${
                duplicateName
                  ? 'border-[var(--error)] focus:border-[var(--error)]'
                  : 'border-[var(--line-strong)] hover:border-[var(--ink-subtle)] focus:border-[var(--accent)] focus:bg-[var(--paper-elevated)]'
              }`}
            />
            {duplicateName && (
              <p className="mt-1 text-xs text-[var(--error)]" role="alert">
                {t('newAgentPanel.errors.duplicateName')}
              </p>
            )}
          </div>

          <div>
            <span className="mb-1.5 block text-xs font-medium text-[var(--ink-muted)]">
              {t('newAgentPanel.agenteamTemplates.config.linkedWorkDirLabel')}
            </span>
            <div className="flex h-9 items-center gap-2 rounded-xl border border-[var(--line)] bg-[var(--paper)] pl-3 pr-1.5">
              <FolderOpenIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-subtle)]" />
              <span
                className={`min-w-0 flex-1 truncate text-xs ${draft.linkedWorkDir ? 'text-[var(--ink)]' : 'text-[var(--ink-subtle)]'}`}
                title={draft.linkedWorkDir || undefined}
                data-template-linked-workdir
              >
                {draft.linkedWorkDir
                  ? shortenPathForDisplay(draft.linkedWorkDir)
                  : t('newAgentPanel.agenteamTemplates.config.linkedWorkDirPlaceholder')}
              </span>
              {draft.linkedWorkDir && (
                <button
                  type="button"
                  disabled={creating}
                  onClick={() => onChangeDraft((prev) => ({ ...prev, linkedWorkDir: '' }))}
                  aria-label={t('newAgentPanel.agenteamTemplates.config.clearWorkDir')}
                  className="rounded p-1 text-[var(--ink-subtle)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]"
                >
                  <CloseIcon className="h-3 w-3" />
                </button>
              )}
              <button
                type="button"
                disabled={creating}
                onClick={onPickWorkDir}
                className="shrink-0 rounded-lg bg-[var(--button-secondary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)] disabled:opacity-50"
              >
                {t('newAgentPanel.agenteamTemplates.config.browseWorkDir')}
              </button>
            </div>
          </div>
        </div>

        {/* Agents Table — Single-Row Aligned Controls */}
        <section
          className="space-y-2"
          aria-label={t('newAgentPanel.agenteamTemplates.config.membersTitle', { count: draft.members.length })}
        >
          <div className="flex items-center justify-between">
            <h3 className="text-xs font-medium text-[var(--ink-muted)]">
              {t('newAgentPanel.agenteamTemplates.config.membersTitle', { count: draft.members.length })}
            </h3>
            <button
              type="button"
              disabled={creating}
              onClick={onAddMember}
              data-template-add-member
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--accent-warm-subtle)] disabled:opacity-50"
            >
              <PlusIcon className="h-3.5 w-3.5" />
              <span>{t(template.addMemberButtonKey)}</span>
            </button>
          </div>

          <div className="divide-y divide-[var(--line)] rounded-xl border border-[var(--line)] bg-[var(--paper)]">
            {draft.members.map((member) => {
              const identityExpanded = Boolean(expandedIdentityIds[member.localId]);
              const isLead = member.roleKind === 'lead';
              return (
                <div key={member.localId} data-template-member-card={member.localId} className="px-3 py-2.5">
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-xs font-semibold ${
                        isLead
                          ? 'bg-[var(--accent)] text-[var(--on-accent)]'
                          : 'bg-[var(--paper-inset)] text-[var(--ink)]'
                      }`}
                    >
                      {member.avatarBadge}
                    </span>

                    <input
                      type="text"
                      value={member.name}
                      disabled={creating}
                      onChange={(event) => updateMember(member.localId, { name: event.target.value })}
                      aria-label={t('newAgentPanel.agenteamTemplates.config.memberNameAria', { role: member.roleTitle })}
                      spellCheck={false}
                      className="w-24 shrink-0 rounded-md border border-transparent bg-transparent px-1.5 py-1 text-sm font-medium text-[var(--ink)] outline-none transition-colors hover:border-[var(--line)] focus:border-[var(--accent)] focus:bg-[var(--paper-elevated)]"
                    />

                    <MemberModelPicker
                      member={member}
                      availableProviders={availableProviders}
                      runtimeDetections={runtimeDetections}
                      antigravityCatalog={antigravityCatalog}
                      codexCliCatalog={codexCliCatalog}
                      disabled={creating}
                      onOpenChange={onChildPopoverOpenChange}
                      onSelect={({ runtime, providerId, model, effortChoices, defaultReasoningEffort }) =>
                        onChangeDraft((prev) => ({
                          ...prev,
                          members: prev.members.map((item) => (
                            item.localId === member.localId
                              ? {
                                  ...item,
                                  runtime,
                                  providerId,
                                  model,
                                  reasoningEffort: reconcileReasoningEffortForChoices(
                                    item.reasoningEffort,
                                    effortChoices,
                                    { defaultReasoningEffort },
                                  ),
                                }
                              : item
                          )),
                        }))
                      }
                      onReasoningEffortChange={(reasoningEffort) => updateMember(member.localId, { reasoningEffort })}
                    />

                    <CustomSelect
                      value={member.permissionMode}
                      options={permissionOptions}
                      onChange={(value) => updateMember(member.localId, { permissionMode: value as TemplatePermissionMode })}
                      disabled={creating}
                      compact
                      popoverMinWidth={128}
                      ariaLabel={t('newAgentPanel.agenteamTemplates.config.permissionAria', { name: member.name })}
                      className="w-[96px] shrink-0"
                    />

                    <button
                      type="button"
                      disabled={creating}
                      onClick={() => setExpandedIdentityIds((prev) => ({
                        ...prev,
                        [member.localId]: !prev[member.localId],
                      }))}
                      aria-expanded={identityExpanded}
                      aria-label={t('newAgentPanel.agenteamTemplates.config.editIdentity')}
                      title={t('newAgentPanel.agenteamTemplates.config.editIdentity')}
                      data-template-member-identity-toggle={member.localId}
                      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-50 ${
                        identityExpanded
                          ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                          : 'text-[var(--ink-subtle)] hover:bg-[var(--paper-inset)] hover:text-[var(--ink)]'
                      }`}
                    >
                      <EditIcon className="h-3.5 w-3.5" />
                    </button>

                    {member.removable ? (
                      <button
                        type="button"
                        disabled={creating}
                        onClick={() => onRemoveMember(member.localId)}
                        aria-label={t('newAgentPanel.agenteamTemplates.config.removeMemberAria', { name: member.name })}
                        title={t('newAgentPanel.agenteamTemplates.config.removeMemberAria', { name: member.name })}
                        data-template-member-remove={member.localId}
                        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--ink-subtle)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--error)] disabled:opacity-50"
                      >
                        <TrashIcon className="h-3.5 w-3.5" />
                      </button>
                    ) : (
                      <span className="h-7 w-7 shrink-0" aria-hidden="true" />
                    )}
                  </div>

                  {identityExpanded && (
                    <div className="mt-2.5 border-t border-[var(--line)] pt-2.5">
                      <textarea
                        value={member.identityPrompt}
                        disabled={creating}
                        rows={4}
                        aria-label={t('newAgentPanel.agenteamTemplates.config.identityTextareaAria', { name: member.name })}
                        onChange={(event) => updateMember(member.localId, { identityPrompt: event.target.value })}
                        className="w-full resize-y rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2 font-mono text-xs leading-relaxed text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>

        {/* Bottom 2-Column Compact Bar: Chatbots + Team Prompts */}
        <div className="space-y-2.5" data-template-workflow-section>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {/* Chatbots */}
            <div data-template-im-section>
              <button
                ref={imButtonRef}
                type="button"
                disabled={creating}
                onClick={() => toggleImMenu(!imMenuOpen)}
                aria-haspopup="menu"
                aria-expanded={imMenuOpen}
                data-template-im-bind-button
                className="flex h-10 w-full items-center justify-between gap-2 rounded-xl border border-[var(--line)] bg-[var(--paper)] px-3 text-left transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
              >
                <span className="flex shrink-0 items-center gap-2 text-xs font-medium text-[var(--ink)]">
                  <MessageCircleIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                  <span>{t('newAgentPanel.agenteamTemplates.config.imSectionTitle')}</span>
                </span>
                <span
                  className={`flex min-w-0 items-center gap-1.5 text-xs ${
                    hasImBinding ? 'font-medium text-[var(--ink)]' : 'text-[var(--ink-subtle)]'
                  }`}
                  data-template-im-selected={hasImBinding ? '' : undefined}
                >
                  {hasImBinding && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)]" aria-hidden="true" />}
                  <span className="truncate">{imStatusLabel}</span>
                  <ChevronDownIcon className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${imMenuOpen ? 'rotate-180' : ''}`} />
                </span>
              </button>

              <Popover
                open={imMenuOpen && !creating}
                onClose={() => toggleImMenu(false)}
                anchorRef={imButtonRef}
                placement="bottom-start"
                className="w-72 p-1.5"
              >
                <div className="flex flex-col gap-0.5" data-template-im-menu>
                  {imBotCandidates.length > 0 ? (
                    imBotCandidates.map((candidate) => {
                      const selected = draft.imBinding.kind === 'existing'
                        && draft.imBinding.candidate.key === candidate.key;
                      const platformLabel = formatImPlatformLabel(candidate.channel, i18n.language);
                      return (
                        <button
                          key={candidate.key}
                          type="button"
                          onClick={() => handleSelectExistingBot(candidate)}
                          data-template-im-option={candidate.key}
                          className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition-colors ${
                            selected
                              ? 'bg-[var(--paper-inset)] font-medium text-[var(--ink)]'
                              : 'text-[var(--ink)] hover:bg-[var(--paper-inset)]'
                          }`}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block truncate font-medium">
                              {platformLabel} · {candidate.displayName}
                            </span>
                            <span className="block truncate text-xs text-[var(--ink-subtle)]">
                              {candidate.isIdle
                                ? t('newAgentPanel.agenteamTemplates.config.imBotIdle')
                                : t('newAgentPanel.agenteamTemplates.config.imBotOwner', { team: candidate.sourceTeamName })}
                            </span>
                          </span>
                          {selected && <CheckIcon className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />}
                        </button>
                      );
                    })
                  ) : (
                    <div className="px-2.5 py-2 text-xs text-[var(--ink-subtle)]">
                      {t('newAgentPanel.agenteamTemplates.config.imNoIdleBots')}
                    </div>
                  )}
                  <div className="my-1 border-t border-[var(--line)]" />
                  <button
                    type="button"
                    onClick={handleSelectWizard}
                    data-template-im-wizard-option
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--paper-inset)]"
                  >
                    <PlusIcon className="h-3.5 w-3.5 shrink-0" />
                    <span>{t('newAgentPanel.agenteamTemplates.config.imOpenWizard')}</span>
                  </button>
                  {hasImBinding && (
                    <button
                      type="button"
                      onClick={handleClearImBinding}
                      data-template-im-unbind
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--paper-inset)] hover:text-[var(--error)]"
                    >
                      <CloseIcon className="h-3.5 w-3.5 shrink-0" />
                      <span>{t('newAgentPanel.agenteamTemplates.config.imUnbind')}</span>
                    </button>
                  )}
                </div>
              </Popover>
            </div>

            {/* Team Prompts */}
            <button
              type="button"
              disabled={creating}
              onClick={() => setWorkflowOpen((prev) => !prev)}
              aria-expanded={workflowOpen}
              data-template-workflow-toggle
              className={`flex h-10 w-full items-center justify-between gap-2 rounded-xl border px-3 text-left transition-colors disabled:opacity-50 ${
                workflowOpen
                  ? 'border-[var(--accent)] bg-[var(--paper-elevated)]'
                  : 'border-[var(--line)] bg-[var(--paper)] hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)]'
              }`}
            >
              <span className="flex shrink-0 items-center gap-2 text-xs font-medium text-[var(--ink)]">
                <DocumentIcon className="h-3.5 w-3.5 shrink-0 text-[var(--ink-muted)]" />
                <span>{t('newAgentPanel.agenteamTemplates.config.workflowTitle')}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1 text-xs text-[var(--ink-subtle)]">
                <span>{t('newAgentPanel.agenteamTemplates.config.workflowEditAction')}</span>
                <ChevronRightIcon className={`h-3 w-3 transition-transform ${workflowOpen ? 'rotate-90' : ''}`} />
              </span>
            </button>
          </div>

          {workflowOpen && (
            <div className="rounded-xl border border-[var(--line)] bg-[var(--paper)] p-3">
              <div className="mb-2 flex items-center gap-1">
                {(['team', 'soul'] as const).map((tab) => {
                  const active = workflowTab === tab;
                  return (
                    <button
                      key={tab}
                      type="button"
                      onClick={() => setWorkflowTab(tab)}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-[var(--paper-inset)] text-[var(--ink)]'
                          : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                      }`}
                    >
                      {tab === 'team' ? 'TEAM.md' : 'SOUL.md'}
                    </button>
                  );
                })}
              </div>
              <textarea
                value={workflowTab === 'team' ? draft.teamMd : draft.soulMd}
                disabled={creating}
                rows={6}
                aria-label={workflowTab === 'team' ? 'TEAM.md' : 'SOUL.md'}
                onChange={(event) => {
                  const value = event.target.value;
                  onChangeDraft((prev) => (
                    workflowTab === 'team' ? { ...prev, teamMd: value } : { ...prev, soulMd: value }
                  ));
                }}
                className="w-full resize-y rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2 font-mono text-xs leading-relaxed text-[var(--ink)] outline-none focus:border-[var(--accent)]"
              />
            </div>
          )}
        </div>
      </div>

      {/* Footer */}
      {error && (
        <p className="shrink-0 break-words px-6 pb-2 text-xs text-[var(--error)]" role="alert">{error}</p>
      )}
      <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--line)] px-6 py-3.5">
        <button
          type="button"
          onClick={onClose}
          disabled={creating}
          className="rounded-full px-4 py-2 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
        >
          {t('newAgentPanel.template.cancel')}
        </button>
        <button
          type="button"
          onClick={onCreate}
          disabled={!canCreate || creating}
          className="flex items-center gap-1.5 rounded-full bg-[var(--button-primary-bg)] px-5 py-2 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:opacity-50"
        >
          {creating ? <LoaderIcon className="h-3.5 w-3.5 animate-spin" /> : <PlusIcon className="h-3.5 w-3.5" />}
          <span>{t('newAgentPanel.team.createButton')}</span>
        </button>
      </div>
    </>
  );
}
