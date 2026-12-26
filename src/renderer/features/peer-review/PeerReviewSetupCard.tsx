import CustomSelect from '@/components/CustomSelect';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
  ADVISORY_TEAM_TEMPLATE_ID,
} from '../../../shared/advisoryTeamPolicy';
import { SYSTEM_CODEX_PROVIDER_ID, ANTIGRAVITY_CLI_PROVIDER_ID, CLAUDE_CODE_CLI_PROVIDER_ID } from '../../../shared/executionTarget';
import { CC_MODELS } from '../../../shared/types/runtime';
import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import { CloseIcon, ShieldCheckIcon, TeamIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { isProviderAvailable } from '@/config/configService';
import { updateEmployee } from '@/config/services/employeeService';
import { suggestUniqueProjectDisplayName } from '../../../shared/projectDisplayName';
import { useConfig } from '@/hooks/useConfig';
import {
  createDraftMembersFromTemplate, createExtraDraftMember,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type TemplateMemberDraft,
} from '@/features/team-templates/builtinTemplates';
import {
  findAvailablePath,
  resolveDefaultParentDir,
} from '@/features/team-templates/teamFolderPath';
import { MemberModelPicker } from '@/features/team-templates/TemplateConfigView';
import { provisionTeamFromTemplate } from '@/features/team-templates/templateProvisioner';
import { useTemplateModelCatalogs } from '@/features/team-templates/useTemplateModelCatalogs';

import { peerReviewErrorMessage } from './peerReviewClient';
import {
  estimatePeerReviewCalls,
  type AdvisoryTeamCandidate,
} from './peerReviewConfig';

export interface PeerReviewSetupCardProps {
  candidates: readonly AdvisoryTeamCandidate[];
  initialRoundMode: PeerReviewRoundMode;
  onLinked: (teamId: string, roundMode: PeerReviewRoundMode) => void;
  onPickerOpen?: (open: boolean) => void;
  onClose: () => void;
}

/**
 * Setup popover shown when peer review is enabled for the first
 * time without a linked advisory team. Supports creating a new persistent
 * read-only advisory team OR explicitly linking an existing team (0 bytes
 * written to existing soul/rule files; moderator seat excluded by default).
 *
 * Hard invariant: default review prompts are host-managed and NEVER displayed.
 */
export function PeerReviewSetupCard({
  candidates,
  initialRoundMode,
  onLinked,
  onPickerOpen,
  onClose,
}: PeerReviewSetupCardProps) {
  const { t, i18n } = useTranslation('chat');
  const {
    projects,
    apiKeys = {},
    providerVerifyStatus = {},
    addProject,
    removeProject,
    refreshConfig,
  } = useConfig();

  const [mode, setMode] = useState<'create' | 'link'>(
    candidates.length > 0 ? 'link' : 'create',
  );
  const [roundMode, setRoundMode] = useState<PeerReviewRoundMode>(initialRoundMode);
  const [selectedTeamId, setSelectedTeamId] = useState<string>(
    candidates[0]?.teamId ?? '',
  );
  const [enableGuardrails, setEnableGuardrails] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const catalogs = useTemplateModelCatalogs(mode === 'create');
  const availableProviders = useMemo(
    () =>
      catalogs.visibleProviders.filter(
        (provider) =>
          isProviderAvailable(provider, apiKeys, providerVerifyStatus) &&
          provider.models.length > 0,
      ),
    [apiKeys, catalogs.visibleProviders, providerVerifyStatus],
  );

  const template = useMemo(() => getBuiltinTeamTemplate(ADVISORY_TEAM_TEMPLATE_ID), []);
  const locale = resolvePromptLocale(i18n.language);

  const [draftMembers, setDraftMembers] = useState<TemplateMemberDraft[]>(() => {
    const base = createDraftMembersFromTemplate(template, catalogs.defaultModelSelection, locale);
    const vendors = ['GPT', 'Gemini', 'Claude'];
    const seats = [...base];
    while (seats.length < 4) {
      seats.push(createExtraDraftMember(template, seats, catalogs.defaultModelSelection, locale));
    }
    return seats.map((member, index) => {
      if (!index) return member;
      const vendor = vendors[index - 1];
      const pattern = [/gpt/i, /gemini/i, /claude/i][index - 1];
      const provider = availableProviders.find(p => p.models.some(m => pattern.test(m.model)));
      const model = provider?.models.find(m => pattern.test(m.model))?.model;
      const cli = [
        { runtime: 'codex', providerId: SYSTEM_CODEX_PROVIDER_ID, model: catalogs.codexCliCatalog?.models?.[0]?.value },
        { runtime: 'antigravity', providerId: ANTIGRAVITY_CLI_PROVIDER_ID, model: catalogs.antigravityCatalog?.models?.[0]?.value },
        { runtime: 'claude-code', providerId: CLAUDE_CODE_CLI_PROVIDER_ID, model: catalogs.runtimeDetections?.['claude-code']?.installed ? CC_MODELS[0]?.value : undefined },
      ][index - 1];
      const target = provider && model
        ? { runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin', providerId: provider.id, model }
        : cli.model ? { ...cli, model: cli.model } : {};
      return { ...member, ...target, name: t('peerReview.toggle.advisor', { vendor }) };
    });
  });
  const [selected, setSelected] = useState(() => new Set(draftMembers.slice(1, 3).map(m => m.localId)));
  const votingDraftMembers = draftMembers.filter(m => selected.has(m.localId));

  const activeCandidate = useMemo(
    () => candidates.find((item) => item.teamId === selectedTeamId) ?? candidates[0] ?? null,
    [candidates, selectedTeamId],
  );

  const seatCount =
    mode === 'create'
      ? votingDraftMembers.length
      : (activeCandidate?.snapshot.seats.length ?? 0);
  const roundCount = roundMode === 'two_round' ? 2 : 1;
  const totalCalls = estimatePeerReviewCalls(seatCount, roundMode);

  const handleCreate = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const parentDir = await resolveDefaultParentDir();
      const baseName = locale === 'zh-CN' ? '顾问团队' : 'Advisory-Team';
      const destPath = parentDir ? await findAvailablePath(parentDir, baseName) : baseName;
      const prompts = getTemplateModePrompts(template, 'general');
      const result = await provisionTeamFromTemplate({
        template,
        destPath,
        displayName: suggestUniqueProjectDisplayName(
          Array.isArray(projects) ? projects : [],
          locale === 'zh-CN' ? '顾问团队' : 'Advisory Team',
        ),
        teamMd: prompts.teamMd[locale],
        soulMd: prompts.soulMd[locale],
        memoryMd: prompts.memoryMd[locale],
        members: [draftMembers[0], ...votingDraftMembers].map((member) => ({ ...member, permissionMode: 'plan' })),
        language: i18n.language,
        addProject,
        removeProject,
        refreshConfig,
      });
      onLinked(result.teamAgentId, roundMode);
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };

  const handleLink = async () => {
    if (busy || !activeCandidate) return;
    setBusy(true);
    setError(null);
    try {
      if (enableGuardrails && activeCandidate.missingGuardrailEmployees.length > 0) {
        await Promise.all(
          activeCandidate.missingGuardrailEmployees.map((emp) =>
            updateEmployee(emp.id, {
              coordinatorGuardrails: {
                ...emp.coordinatorGuardrails,
                ...ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
              },
            }),
          ),
        );
      }
      onLinked(activeCandidate.teamId, roundMode);
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label={t('peerReview.setup.title')}
      data-testid="peer-review-setup-card"
      className="bg-[var(--paper-elevated)] p-3.5 text-sm text-[var(--ink)] shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          <TeamIcon className="size-4 shrink-0 text-[var(--accent)]" />
          <span>{t(mode === 'create' ? 'peerReview.setup.title' : 'peerReview.setup.linkExisting')}</span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setError(null);
              setMode(mode === 'create' ? 'link' : 'create');
            }}
            className="rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover-bg)] motion-reduce:transition-none"
          >
            {t(
              mode === 'create'
                ? 'peerReview.setup.linkExisting'
                : 'peerReview.setup.createNew',
            )}
          </button>
          <button
            type="button"
            disabled={busy}
            aria-label={t('peerReview.close')}
            onClick={onClose}
            className="inline-flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] motion-reduce:transition-none"
          >
            <CloseIcon className="size-3.5" />
          </button>
        </div>
      </div>

      {mode === 'create' ? (
        <div className="mt-3 space-y-2.5">
          <div className="divide-y divide-[var(--line)] rounded-xl border border-[var(--line)]">
            <div className="flex items-center justify-between px-3 py-2 text-xs">
              {t('peerReview.setup.lead')}<span className="text-[var(--ink-muted)]">{t('peerReview.setup.leadHint')}</span>
            </div>
            {draftMembers.slice(1).map((member, index) => (
              <div key={member.localId} className="flex min-h-11 items-center justify-between gap-2 px-3 py-1.5">
                <label className="flex w-2/5 items-center gap-2 text-xs font-medium">
                  <input type="checkbox" checked={selected.has(member.localId)} disabled={busy}
                    className="accent-[var(--accent)]"
                    onChange={() => {
                      const next = new Set(selected);
                      if (next.has(member.localId)) next.delete(member.localId);
                      else next.add(member.localId);
                      setSelected(next);
                    }} />
                  <ModelVendorIcon modelId={['gpt-4o', 'gemini', 'claude'][index]} className="size-4" />
                  {member.name}
                </label>
                {!selected.has(member.localId) ? <span className="text-xs text-[var(--ink-muted)]">{t('peerReview.setup.optional')}</span> :
                <MemberModelPicker onOpenChange={onPickerOpen}
                  member={member}
                  availableProviders={availableProviders}
                  runtimeDetections={catalogs.runtimeDetections}
                  antigravityCatalog={catalogs.antigravityCatalog}
                  codexCliCatalog={catalogs.codexCliCatalog}
                  disabled={busy}
                  onSelect={(sel) => {
                    setDraftMembers((prev) =>
                      prev.map((item) =>
                        item.localId === member.localId
                          ? {
                              ...item,
                              runtime: sel.runtime,
                              providerId: sel.providerId,
                              model: sel.model,
                              reasoningEffort: sel.defaultReasoningEffort ?? item.reasoningEffort,
                            }
                          : item,
                      ),
                    );
                  }}
                  onReasoningEffortChange={(effort) => {
                    setDraftMembers((prev) =>
                      prev.map((item) =>
                        item.localId === member.localId
                          ? { ...item, reasoningEffort: effort }
                          : item,
                      ),
                    );
                  }}
                />}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="mt-3 space-y-2.5">
          {candidates.length === 0 ? (
            <p className="text-xs text-[var(--ink-muted)]">{t('peerReview.setup.noTeam')}</p>
          ) : (
            <>
              <label className="flex items-center gap-2 text-xs">
                <span className="shrink-0 text-[var(--ink-muted)]">
                  {t('peerReview.setup.team')}
                </span>
                <CustomSelect value={activeCandidate?.teamId ?? ''} disabled={busy}
                  options={candidates.map(item => ({value: item.teamId, label: item.name}))}
                  onChange={setSelectedTeamId} />
              </label>

              {activeCandidate && (
                <div className="space-y-2 rounded-xl border border-[var(--line)] px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {activeCandidate.snapshot.seats.map((seat) => (
                      <span
                        key={seat.seatId}
                        className="inline-flex items-center gap-1 rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs text-[var(--ink)]"
                      >
                        {seat.modelId && (
                          <ModelVendorIcon
                            modelId={seat.modelId}
                            modelName={seat.displayName}
                            className="size-3 shrink-0"
                          />
                        )}
                        <span>{seat.displayName}</span>
                      </span>
                    ))}
                    <span className="ml-auto text-xs text-[var(--ink-muted)]">
                      {t(`peerReview.diversity.${activeCandidate.snapshot.panelDiversity}`)}
                    </span>
                  </div>

                  {activeCandidate.missingGuardrailEmployees.length > 0 && (
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-[var(--ink-muted)]">
                      <input
                        type="checkbox"
                        checked={enableGuardrails}
                        disabled={busy}
                        onChange={(event) => setEnableGuardrails(event.target.checked)}
                        className="accent-[var(--accent)]"
                      />
                      <ShieldCheckIcon className="size-3.5 shrink-0 text-[var(--accent)]" />
                      <span>
                        {t('peerReview.setup.addGuardrail', {
                          names: activeCandidate.missingGuardrailEmployees
                            .map((emp) => emp.name)
                            .join('、'),
                        })}
                      </span>
                    </label>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      )}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2.5">
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-[var(--ink-muted)]">{t('peerReview.setup.rounds')}</span>
          {(['one_round', 'two_round'] as const).map((option) => (
            <button
              key={option}
              type="button"
              disabled={busy}
              aria-pressed={roundMode === option}
              onClick={() => setRoundMode(option)}
              className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors motion-reduce:transition-none ${
                roundMode === option
                  ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                  : 'border-[var(--line)] text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
              }`}
            >
              {t(`peerReview.rounds.${option}`)}
            </button>
          ))}
        </div>

        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-[var(--ink-muted)]">
            {t('peerReview.setup.calls', {
              total: totalCalls,
              seats: seatCount,
              rounds: roundCount,
            })}
          </span>
          <button
            type="button"
            disabled={busy || !seatCount || (mode === 'link' && (!activeCandidate || (!enableGuardrails && activeCandidate.missingGuardrailEmployees.length > 0)))}
            onClick={() => void (mode === 'create' ? handleCreate() : handleLink())}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
          >
            {mode === 'create'
              ? t(busy ? 'peerReview.setup.creating' : 'peerReview.setup.create')
              : t(busy ? 'peerReview.setup.linking' : 'peerReview.setup.link')}
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--error)]">
          {error}
        </p>
      )}
    </section>
  );
}
