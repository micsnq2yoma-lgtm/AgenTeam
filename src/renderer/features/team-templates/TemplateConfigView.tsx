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
import { GroupedModelList, providerModelGroups } from '@/components/GroupedModelList';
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
import type { Provider, ProviderVerifyStatus } from '@/config/types';
import { resolveProviderModelDisplayName } from '@/utils/modelDisplayName';
import { isImeComposingEvent } from '@/utils/imeKeyboard';
import { shortenPathForDisplay } from '@/utils/pathDetection';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import {
  TEMPLATE_PERMISSION_MODES,
  TEMPLATE_REASONING_EFFORTS,
  type BuiltinTeamTemplate,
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
  teamName: string;
  linkedWorkDir: string;
  members: TemplateMemberDraft[];
  imBinding: TemplateImBindingSelection;
  teamMd: string;
  soulMd: string;
  memoryMd: string;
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

const EFFORT_LABEL_KEYS: Record<TemplateReasoningEffort, string> = {
  low: 'newAgentPanel.agenteamTemplates.config.effortLow',
  medium: 'newAgentPanel.agenteamTemplates.config.effortMedium',
  high: 'newAgentPanel.agenteamTemplates.config.effortHigh',
};

const PERMISSION_LABEL_KEYS: Record<TemplatePermissionMode, string> = {
  plan: 'newAgentPanel.agenteamTemplates.config.permissionPlan',
  ask: 'newAgentPanel.agenteamTemplates.config.permissionAsk',
  auto: 'newAgentPanel.agenteamTemplates.config.permissionAuto',
  full_access: 'newAgentPanel.agenteamTemplates.config.permissionFullAccess',
};

function MemberModelPicker({
  member,
  availableProviders,
  disabled,
  onSelect,
  onOpenChange,
}: {
  member: TemplateMemberDraft;
  availableProviders: readonly Provider[];
  disabled: boolean;
  onSelect: (selection: { runtime: string; providerId: string; model: string }) => void;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation('launcher');
  const [open, setOpenState] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);

  const setOpen = (next: boolean) => {
    setOpenState(next);
    onOpenChange?.(next);
  };

  const selectedProvider = availableProviders.find((p) => p.id === member.providerId);
  const displayName = useMemo(() => {
    if (selectedProvider && member.model) {
      return resolveProviderModelDisplayName(selectedProvider, member.model, member.model);
    }
    if (member.model) return member.model;
    return t('newAgentPanel.agenteamTemplates.config.defaultModel');
  }, [member.model, selectedProvider, t]);

  const groups = useMemo(
    () => providerModelGroups(availableProviders, (providerId, model) => {
      const provider = availableProviders.find((p) => p.id === providerId);
      const runtime = isRuntimeBackedProvider(provider) ? 'codex' : 'builtin';
      onSelect({ runtime, providerId, model });
      setOpen(false);
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setOpen only toggles local state
    [availableProviders, onSelect],
  );

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        onClick={() => setOpen(!open)}
        aria-label={t('newAgentPanel.agenteamTemplates.config.modelAria', { name: member.name })}
        data-template-member-model-trigger={member.localId}
        className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 text-left text-xs transition-colors hover:border-[var(--ink-subtle)] disabled:cursor-not-allowed disabled:opacity-60"
      >
        {member.model ? (
          <ModelVendorIcon modelId={member.model} modelName={displayName} className="h-3.5 w-3.5 shrink-0" />
        ) : null}
        <span className={`min-w-0 flex-1 truncate ${member.model ? 'font-medium text-[var(--ink)]' : 'text-[var(--ink-muted)]'}`}>
          {displayName}
        </span>
        <ChevronDownIcon className={`h-3 w-3 shrink-0 text-[var(--ink-muted)] transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      <Popover
        open={open && !disabled}
        onClose={() => setOpen(false)}
        anchorRef={triggerRef}
        placement="bottom-start"
        maxHeight="320px"
        className="flex w-[280px] max-w-[calc(100vw-24px)] flex-col rounded-xl shadow-lg"
      >
        {availableProviders.length === 0 ? (
          <div className="px-3 py-2.5 text-xs text-[var(--ink-muted)]">
            {t('newAgentPanel.agenteamTemplates.config.noModelsAvailable')}
          </div>
        ) : (
          <GroupedModelList
            groups={groups}
            selectedGroupId={member.providerId || undefined}
            selectedModelId={member.model || undefined}
            onDismiss={() => setOpen(false)}
          />
        )}
      </Popover>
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
    () => providers.filter((provider) => isProviderAvailable(provider, apiKeys, verifyStatus) && provider.models.length > 0),
    [apiKeys, providers, verifyStatus],
  );

  const effortOptions = useMemo<SelectOption[]>(
    () => TEMPLATE_REASONING_EFFORTS.map((level) => ({
      value: level,
      label: t(EFFORT_LABEL_KEYS[level]),
    })),
    [t],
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
                      disabled={creating}
                      onOpenChange={onChildPopoverOpenChange}
                      onSelect={(selection) => updateMember(member.localId, selection)}
                    />

                    <CustomSelect
                      value={member.reasoningEffort}
                      options={effortOptions}
                      onChange={(value) => updateMember(member.localId, { reasoningEffort: value as TemplateReasoningEffort })}
                      disabled={creating}
                      compact
                      popoverMinWidth={112}
                      ariaLabel={t('newAgentPanel.agenteamTemplates.config.effortAria', { name: member.name })}
                      className="w-[76px] shrink-0"
                    />

                    <CustomSelect
                      value={member.permissionMode}
                      options={permissionOptions}
                      onChange={(value) => updateMember(member.localId, { permissionMode: value as TemplatePermissionMode })}
                      disabled={creating}
                      compact
                      popoverMinWidth={128}
                      ariaLabel={t('newAgentPanel.agenteamTemplates.config.permissionAria', { name: member.name })}
                      className="w-[76px] shrink-0"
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
