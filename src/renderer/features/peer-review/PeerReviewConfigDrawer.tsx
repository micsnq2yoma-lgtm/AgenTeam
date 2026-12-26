import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { createExtraDraftMember, getBuiltinTeamTemplate } from '../team-templates/builtinTemplates';
import { buildEmployeeDefaultTarget, provisionEmployeeSession } from '../team-templates/templateProvisioner';
import { ADVISORY_TEAM_COORDINATOR_GUARDRAILS, ADVISORY_TEAM_TEMPLATE_ID, resolveAdvisoryTeamReadOnlyPermissionMode } from '../../../shared/advisoryTeamPolicy';
import type { RuntimeType } from '../../../shared/types/runtime';
import { deleteSession, updateSession } from '@/api/sessionClient';
import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import { CloseIcon, SlidersIcon } from '@/components/icons';
import { isProviderAvailable } from '@/config/configService';
import { createEmployee, updateEmployee } from '@/config/services/employeeService';
import { useConfig } from '@/hooks/useConfig';
import type { TemplateMemberDraft } from '@/features/team-templates/builtinTemplates';
import { MemberModelPicker } from '@/features/team-templates/TemplateConfigView';
import { useTemplateModelCatalogs } from '@/features/team-templates/useTemplateModelCatalogs';

import { peerReviewErrorMessage } from './peerReviewClient';
import {
  estimatePeerReviewCalls,
  type AdvisoryTeamCandidate,
} from './peerReviewConfig';

export interface PeerReviewConfigDrawerProps {
  candidate: AdvisoryTeamCandidate;
  roundMode: PeerReviewRoundMode;
  onRoundModeChange: (next: PeerReviewRoundMode) => void;
  onSwitchTeam?: () => void;
  onPickerOpen?: (open: boolean) => void;
  onClose: () => void;
}

interface SeatEditState {
  employeeId: string;
  draft: TemplateMemberDraft;
  dirty: boolean;
  isNew?: boolean;
}

/**
 * Lightweight configuration drawer for a linked advisory team.
 * New seats use an isolated read-only session and the advisory guardrails.
 * Hard invariant: NEVER renders default review prompts.
 */
export function PeerReviewConfigDrawer({
  candidate,
  roundMode,
  onRoundModeChange,
  onSwitchTeam,
  onPickerOpen,
  onClose,
}: PeerReviewConfigDrawerProps) {
  const { t, i18n } = useTranslation('chat');
  const { apiKeys = {}, providerVerifyStatus = {} } = useConfig();
  const catalogs = useTemplateModelCatalogs(true);

  const availableProviders = useMemo(
    () =>
      catalogs.visibleProviders.filter(
        (provider) =>
          isProviderAvailable(provider, apiKeys, providerVerifyStatus) &&
          provider.models.length > 0,
      ),
    [apiKeys, catalogs.visibleProviders, providerVerifyStatus],
  );

  const [localRoundMode, setLocalRoundMode] = useState<PeerReviewRoundMode>(roundMode);
  const [seats, setSeats] = useState<SeatEditState[]>(() =>
    candidate.employees
      .filter(emp => candidate.snapshot.seats.some(s => s.employeeId === emp.id))
      .map((emp) => ({
        employeeId: emp.id,
        dirty: false,
        draft: {
          localId: emp.id,
          roleKind: 'member', avatarBadge: '', imDefaultReceiver: false, removable: false,
          name: emp.name,
          roleTitle: emp.roleTitle ?? '',
          runtime: emp.defaultTarget?.runtime ?? 'builtin',
          providerId: emp.defaultTarget?.providerId ?? '',
          model: emp.defaultTarget?.model ?? '',
          reasoningEffort: emp.defaultTarget?.reasoningEffort ?? 'medium',
          permissionMode: 'plan',
          identityPrompt: '',
        },
      })),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const roundCount = localRoundMode === 'two_round' ? 2 : 1;
  const totalCalls = estimatePeerReviewCalls(seats.length, localRoundMode);

  const handleSave = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const dirtySeats = seats.filter((item) => item.dirty && !item.isNew);
      await Promise.all(
        dirtySeats.map(async item => {
          const { runtime, providerId, model, reasoningEffort } = item.draft;
          const defaultTarget = { runtime, providerId, model, reasoningEffort };
          const emp = candidate.employees.find(e => e.id === item.employeeId);
          if (emp?.activeSessionId) {
            const { buildEmployeeSessionTargetPatch } = await import('@/components/AgentSettings/TeamEmployeesTab');
            await updateSession(emp.activeSessionId, buildEmployeeSessionTargetPatch(defaultTarget));
          }
          await updateEmployee(item.employeeId, { defaultTarget });
        }),
      );
      const added = seats.find(item => item.isNew);
      if (added) {
        const { name, runtime, providerId, model, reasoningEffort, roleTitle } = added.draft;
        const session = await provisionEmployeeSession({
          agentDir: candidate.workspacePath, name, runtime, providerId, model, reasoningEffort,
          permissionMode: 'plan', advisoryReadOnly: true,
        });
        try {
          await createEmployee({
            name, roleTitle, teamAgentId: candidate.teamId, activeSessionId: session.id,
            defaultTarget: buildEmployeeDefaultTarget(added.draft),
            coordinatorGuardrails: ADVISORY_TEAM_COORDINATOR_GUARDRAILS,
            permissionMode: resolveAdvisoryTeamReadOnlyPermissionMode(runtime as RuntimeType),
          });
        } catch (error) {
          await deleteSession(session.id);
          throw error;
        }
      }
      onRoundModeChange(localRoundMode);
      onClose();
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section
      aria-label={t('peerReview.drawer.title')}
      data-testid="peer-review-config-drawer"
      className="bg-[var(--paper-elevated)] p-3.5 text-sm text-[var(--ink)] shadow-sm"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 font-medium">
          <SlidersIcon className="size-4 shrink-0 text-[var(--accent)]" />
          <span>{t('peerReview.drawer.title')}</span>
          <span className="text-xs font-normal text-[var(--ink-muted)]">{candidate.name}</span>
        </div>
        <div className="flex items-center gap-1.5">
          {onSwitchTeam && (
            <button
              type="button"
              disabled={saving}
              onClick={onSwitchTeam}
              className="rounded-md px-2 py-1 text-xs font-medium text-[var(--accent)] transition-colors hover:bg-[var(--hover-bg)] motion-reduce:transition-none"
            >
              {t('peerReview.setup.linkExisting')}
            </button>
          )}
          <button
            type="button"
            disabled={saving}
            aria-label={t('peerReview.close')}
            onClick={onClose}
            className="inline-flex size-6 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] motion-reduce:transition-none"
          >
            <CloseIcon className="size-3.5" />
          </button>
        </div>
      </div>

      <div className="mt-3 space-y-2">
        <div className="flex items-center justify-between text-xs text-[var(--ink-muted)]">
          {t('peerReview.drawer.seats')}
          <button type="button" className="text-[var(--accent)] disabled:opacity-50"
            disabled={saving || seats.some(item => item.isNew)}
            onClick={() => {
              const draft = createExtraDraftMember(getBuiltinTeamTemplate(ADVISORY_TEAM_TEMPLATE_ID),
                seats.map(item => item.draft), catalogs.defaultModelSelection, i18n.language);
              setSeats([...seats, { employeeId: draft.localId, draft, dirty: true, isNew: true }]);
            }}>
            + {t('peerReview.drawer.add')}
          </button>
        </div>
        {seats.map((seat) => (
          <div
            key={seat.employeeId}
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--line)] px-3 py-2"
          >
            <span className="w-2/5 truncate text-xs font-medium text-[var(--ink)]">{seat.draft.name}</span>
            <MemberModelPicker onOpenChange={onPickerOpen}
              member={seat.draft}
              availableProviders={availableProviders}
              runtimeDetections={catalogs.runtimeDetections}
              antigravityCatalog={catalogs.antigravityCatalog}
              codexCliCatalog={catalogs.codexCliCatalog}
              disabled={saving}
              onSelect={(sel) => {
                setSeats((prev) =>
                  prev.map((item) =>
                    item.employeeId === seat.employeeId
                      ? {
                          ...item,
                          dirty: true,
                          draft: {
                            ...item.draft,
                            runtime: sel.runtime,
                            providerId: sel.providerId,
                            model: sel.model,
                            reasoningEffort:
                              sel.defaultReasoningEffort ?? item.draft.reasoningEffort,
                          },
                        }
                      : item,
                  ),
                );
              }}
              onReasoningEffortChange={(effort) => {
                setSeats((prev) =>
                  prev.map((item) =>
                    item.employeeId === seat.employeeId
                      ? {
                          ...item,
                          dirty: true,
                          draft: { ...item.draft, reasoningEffort: effort },
                        }
                      : item,
                  ),
                );
              }}
            />
          </div>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--line)] pt-2.5">
        <div className="flex items-center gap-1.5">
          <span className="text-xs text-[var(--ink-muted)]">{t('peerReview.setup.rounds')}</span>
          {(['one_round', 'two_round'] as const).map((option) => (
            <button
              key={option}
              type="button"
              disabled={saving}
              aria-pressed={localRoundMode === option}
              onClick={() => setLocalRoundMode(option)}
              className={`rounded-md border px-2 py-0.5 text-xs font-medium transition-colors motion-reduce:transition-none ${
                localRoundMode === option
                  ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] text-[var(--accent)]'
                  : 'border-[var(--line)] text-[var(--ink-muted)] hover:border-[var(--line-strong)] hover:text-[var(--ink)]'
              }`}
            >
              {t(`peerReview.rounds.${option}`)}
            </button>
          ))}
        </div>

        <span className="text-xs text-[var(--ink-muted)]">
          {t('peerReview.setup.calls', {
            total: totalCalls,
            seats: seats.length,
            rounds: roundCount,
          })}
        </span>
      </div>

      <div className="mt-2.5 flex items-center justify-between gap-2">
        <span className="text-xs text-[var(--ink-muted)]">{t('peerReview.drawer.builtin')}</span>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
        >
          {t(saving ? 'peerReview.drawer.saving' : 'peerReview.drawer.save')}
        </button>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-xs text-[var(--error)]">
          {error}
        </p>
      )}
    </section>
  );
}
