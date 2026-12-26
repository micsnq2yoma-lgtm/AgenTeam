import { getSessions } from '@/api/sessionClient';
import { resolveEffectiveEmployeeTarget } from '../../../shared/employeeEffectiveTarget';
import { isRuntimeBackedProvider } from '../../../shared/providerExecution';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ADVISORY_TEAM_TEMPLATE_ID } from '../../../shared/advisoryTeamPolicy';
import {
  SYSTEM_CODEX_PROVIDER_ID,
  ANTIGRAVITY_CLI_PROVIDER_ID,
  CLAUDE_CODE_CLI_PROVIDER_ID,
} from '../../../shared/executionTarget';
import { CC_MODELS } from '../../../shared/types/runtime';
import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import { CloseIcon, UserIcon, PlusIcon, ChevronRightIcon } from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { isProviderAvailable } from '@/config/configService';
import { selectedReviewIds } from './peerReviewConfig';
import { saveReviewSeats, type SeatEditState } from './saveReviewSeats';
import { formatReasoningEffortLabel } from '@/components/chat-input/ChatModelPickerPopover';
import { reasoningEffortChoices } from '../../../shared/reasoningEffort';
import { ReviewSelect } from './ReviewSelect';
import { suggestUniqueProjectDisplayName } from '../../../shared/projectDisplayName';
import { useConfig } from '@/hooks/useConfig';
import {
  createDraftMembersFromTemplate,
  createExtraDraftMember,
  getBuiltinTeamTemplate,
  getTemplateModePrompts,
  resolvePromptLocale,
  type TemplateMemberDraft,
} from '@/features/team-templates/builtinTemplates';
import { findAvailablePath, resolveDefaultParentDir } from '@/features/team-templates/teamFolderPath';
import { MemberModelPicker } from '@/features/team-templates/TemplateConfigView';
import { provisionTeamFromTemplate } from '@/features/team-templates/templateProvisioner';
import { useTemplateModelCatalogs } from '@/features/team-templates/useTemplateModelCatalogs';

import { peerReviewErrorMessage } from './peerReviewClient';
import { estimatePeerReviewCalls, type AdvisoryTeamCandidate } from './peerReviewConfig';

export interface PeerReviewSetupCardProps {
  team?: AdvisoryTeamCandidate;
  configure: boolean;
  onTeam: (id: string) => void;
  candidates: readonly AdvisoryTeamCandidate[];
  initialRoundMode: PeerReviewRoundMode;
  onLinked: (teamId: string, roundMode: PeerReviewRoundMode, ids?: string[]) => void;
  onPickerOpen?: (open: boolean) => void;
  onClose: () => void;
}

export function PeerReviewSetupCard({
  candidates,
  team,
  configure,
  onTeam,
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

  const [mode, setMode] = useState<'create' | 'link'>(candidates.length > 0 ? 'link' : 'create');
  const [roundMode, setRoundMode] = useState<PeerReviewRoundMode>(initialRoundMode);
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    dialog.current?.querySelector<HTMLButtonElement>('header button')?.focus({ preventScroll: true });
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const catalogs = useTemplateModelCatalogs(configure || mode === 'create');
  const availableProviders = useMemo(
    () =>
      catalogs.visibleProviders.filter(
        (provider) =>
          isProviderAvailable(provider, apiKeys, providerVerifyStatus) && provider.models.length > 0,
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
      const provider = availableProviders.find((p) => p.models.some((m) => pattern.test(m.model)));
      const model = provider?.models.find((m) => pattern.test(m.model))?.model;
      const cli = [
        {
          runtime: 'codex',
          providerId: SYSTEM_CODEX_PROVIDER_ID,
          model: catalogs.codexCliCatalog?.models?.[0]?.value,
        },
        {
          runtime: 'antigravity',
          providerId: ANTIGRAVITY_CLI_PROVIDER_ID,
          model: catalogs.antigravityCatalog?.models?.[0]?.value,
        },
        {
          runtime: 'claude-code',
          providerId: CLAUDE_CODE_CLI_PROVIDER_ID,
          model: catalogs.runtimeDetections?.['claude-code']?.installed ? CC_MODELS[0]?.value : undefined,
        },
      ][index - 1];
      const target =
        provider && model
          ? {
              runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin',
              providerId: provider.id,
              model,
            }
          : cli.model
            ? { ...cli, model: cli.model }
            : {};
      return {
        ...member,
        ...target,
        name: t('peerReview.toggle.advisor', { vendor }),
      };
    });
  });
  const [selected, setSelected] = useState(() => new Set(draftMembers.slice(1, 3).map((m) => m.localId)));
  const votingDraftMembers = draftMembers.filter((m) => selected.has(m.localId));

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
        members: [draftMembers[0], ...votingDraftMembers].map((member) => ({
          ...member,
          permissionMode: 'plan',
        })),
        language: i18n.language,
        addProject,
        removeProject,
        refreshConfig,
      });
      onLinked(
        result.teamAgentId,
        roundMode,
        result.employees?.slice(1).map((e) => e.id),
      );
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };

  const creating = mode === 'create';
  const [expanded, setExpanded] = useState(false);
  const [checked, setChecked] = useState(() => new Set(team ? selectedReviewIds(team) : []));
  const [seats, setSeats] = useState<SeatEditState[]>(() =>
    (team?.employees ?? [])
      .filter((e) => e.id !== team?.moderatorEmployee?.id)
      .map((e) => ({
        employeeId: e.id,
        dirty: false,
        draft: {
          localId: e.id,
          roleKind: 'member',
          avatarBadge: '',
          imDefaultReceiver: false,
          removable: false,
          name: e.name,
          roleTitle: e.roleTitle ?? '',
          runtime: e.defaultTarget?.runtime ?? 'builtin',
          providerId: e.defaultTarget?.providerId ?? '',
          model: e.defaultTarget?.model ?? '',
          reasoningEffort: e.defaultTarget?.reasoningEffort ?? 'medium',
          permissionMode: 'plan',
          identityPrompt: '',
        },
      })),
  );
  useEffect(() => {
    if (!team || creating) return;
    let current = true;
    void getSessions(team.workspacePath)
      .then((sessions) => {
        if (!current || !Array.isArray(sessions)) return;
        setSeats((prev) =>
          prev.map((seat) => {
            const emp = team.employees.find((e) => e.id === seat.employeeId);
            if (!emp || seat.dirty) return seat;
            const target = resolveEffectiveEmployeeTarget(
              emp,
              sessions.find((s) => s.id === emp.activeSessionId),
            );
            return target
              ? {
                  ...seat,
                  draft: {
                    ...seat.draft,
                    runtime: target.runtime ?? seat.draft.runtime,
                    providerId: target.providerId ?? '',
                    model: target.model ?? '',
                    reasoningEffort: target.reasoningEffort ?? 'medium',
                  },
                }
              : seat;
          }),
        );
      })
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [team, creating]);
  const others = seats.filter((s) => team?.snapshot.excludedModeratorIds.includes(s.employeeId));
  const count = creating ? selected.size : checked.size;
  const rounds = roundMode === 'two_round' ? 2 : 1;
  const save = async () => {
    if (busy || count < 2) return;
    if (creating) return handleCreate();
    if (!team) return;
    setBusy(true);
    try {
      const active = seats.filter((s) => checked.has(s.employeeId));
      const ids = configure ? await saveReviewSeats(team, active) : active.map((s) => s.employeeId);
      onLinked(team.teamId, roundMode, ids);
    } catch (err) {
      setError(peerReviewErrorMessage(err, t('peerReview.failed')));
    } finally {
      setBusy(false);
    }
  };
  const edit = (id: string, patch: Partial<TemplateMemberDraft>) => {
    if (creating) setDraftMembers((prev) => prev.map((m) => (m.localId === id ? { ...m, ...patch } : m)));
    else
      setSeats((prev) =>
        prev.map((s) => (s.employeeId === id ? { ...s, dirty: true, draft: { ...s.draft, ...patch } } : s)),
      );
  };
  const row = (m: TemplateMemberDraft) => {
    const id = m.localId;
    const enabled = (creating ? selected : checked).has(id);
    const effort = m.reasoningEffort || 'default';
    const label = (level: string) =>
      t('peerReview.setup.thinking') +
      ' ' +
      t('peerReview.setup.effort.' + level, { defaultValue: formatReasoningEffortLabel(level, t) });
    const choices = reasoningEffortChoices(
      m.runtime,
      availableProviders.find((p) => p.id === m.providerId)?.apiProtocol,
      m.providerId,
      m.model,
    );
    return (
      <div className="sr" key={id}>
        <label className="min-w-0">
          <input
            type="checkbox"
            aria-label={m.name}
            checked={enabled}
            disabled={busy}
            onChange={() => {
              const next = new Set(creating ? selected : checked);
              if (enabled) next.delete(id);
              else next.add(id);
              (creating ? setSelected : setChecked)(next);
            }}
          />
          <ModelVendorIcon modelId={m.model} modelName={m.name} className="size-[17px] shrink-0" />
          <b className="truncate">{m.name}</b>
        </label>
        <span className="sp" />
        {!enabled ? (
          <small>{t('peerReview.setup.skip')}</small>
        ) : !configure && !creating ? (
          <small className="truncate">
            {m.model} · {label(effort)}
          </small>
        ) : (
          <div className="pr-pickers">
            <MemberModelPicker
              member={m}
              onOpenChange={onPickerOpen}
              availableProviders={availableProviders}
              runtimeDetections={catalogs.runtimeDetections}
              antigravityCatalog={catalogs.antigravityCatalog}
              codexCliCatalog={catalogs.codexCliCatalog}
              disabled={busy}
              onSelect={(sel) =>
                edit(id, {
                  runtime: sel.runtime,
                  providerId: sel.providerId,
                  model: sel.model,
                  reasoningEffort: sel.defaultReasoningEffort ?? effort,
                })
              }
              onReasoningEffortChange={(reasoningEffort) => edit(id, { reasoningEffort })}
            />
            <ReviewSelect
              ariaLabel={m.name + ' ' + t('peerReview.setup.thinking')}
              value={effort}
              disabled={busy}
              options={Array.from(new Set(['default', ...(choices ?? []), effort])).map((value) => ({
                value,
                label: label(value),
              }))}
              onChange={(reasoningEffort) => edit(id, { reasoningEffort })}
            />
          </div>
        )}
      </div>
    );
  };
  const title = t(
    configure ? 'peerReview.drawer.title' : creating ? 'peerReview.setup.title' : 'peerReview.name',
  );
  return (
    <section
      ref={dialog}
      role="dialog"
      aria-label={title}
      aria-modal={configure}
      data-testid={configure ? 'peer-review-config-drawer' : 'peer-review-setup-card'}
      className="pr-card overflow-y-auto"
    >
      <header className="hd">
        <b>{title}</b>
        {!creating && team && (
          <ReviewSelect
            className="pr-team"
            ariaLabel={t('peerReview.setup.team')}
            value={team.teamId}
            options={candidates.map((c) => ({
              value: c.teamId,
              label: c.name,
            }))}
            disabled={busy}
            onChange={onTeam}
          />
        )}
        <span className="sp" />
        {!configure && candidates.length > 0 && (
          <button
            type="button"
            className="tx-b"
            disabled={busy}
            onClick={() => {
              setMode(creating ? 'link' : 'create');
              setError(null);
            }}
          >
            {t(creating ? 'peerReview.setup.linkExisting' : 'peerReview.setup.title')}
          </button>
        )}
        <button type="button" className="tx-b" onClick={onClose} aria-label={t('peerReview.toggle.off')}>
          <CloseIcon className="size-4" />
        </button>
      </header>
      <div className="sl">
        {!configure && (
          <div className="sr">
            <UserIcon className="size-4" />
            <b>{t('peerReview.setup.lead')}</b>
            <span className="sp" />
            <small>{t('peerReview.setup.leadHint')}</small>
          </div>
        )}
        {creating
          ? draftMembers.slice(1).map(row)
          : seats.filter((s) => !others.includes(s)).map((s) => row(s.draft))}
        {!creating && others.length > 0 && (
          <>
            <button
              type="button"
              className="oth"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <ChevronRightIcon className="ic size-3" />
              <span className="truncate">
                {t('peerReview.setup.other', {
                  names: others.map((s) => s.draft.name).join('、'),
                })}
              </span>
            </button>
            {expanded && others.map((s) => row(s.draft))}
          </>
        )}
      </div>
      {configure && (
        <ReviewSelect
          className="pr-add"
          triggerIcon={<PlusIcon className="size-3.5" />}
          value=""
          placeholder={t('peerReview.drawer.add')}
          disabled={busy || seats.some((s) => s.isNew)}
          options={['GPT', 'Gemini', 'Claude', 'DeepSeek'].map((value) => ({
            value,
            label: value,
          }))}
          onChange={(vendor) => {
            const draft = createExtraDraftMember(
              template,
              seats.map((s) => s.draft),
              catalogs.defaultModelSelection,
              i18n.language,
            );
            const preset = draftMembers.find((m) => m.name.includes(vendor));
            const provider = availableProviders.find((p) =>
              p.models.some((m) => m.model.toLowerCase().includes(vendor.toLowerCase())),
            );
            const model = provider?.models.find((m) => m.model.toLowerCase().includes(vendor.toLowerCase()));
            const target =
              provider && model
                ? {
                    providerId: provider.id,
                    model: model.model,
                    runtime: isRuntimeBackedProvider(provider) ? 'codex' : 'builtin',
                  }
                : preset
                  ? {
                      runtime: preset.runtime,
                      providerId: preset.providerId,
                      model: preset.model,
                    }
                  : {};
            setSeats([
              ...seats,
              {
                employeeId: draft.localId,
                dirty: true,
                isNew: true,
                draft: {
                  ...draft,
                  ...target,
                  name: t('peerReview.toggle.advisor', { vendor }),
                },
              },
            ]);
            setChecked(new Set([...checked, draft.localId]));
          }}
        />
      )}
      <div className="rw">
        {t('peerReview.setup.rounds')}
        <div className="sg" role="radiogroup" aria-label={t('peerReview.setup.rounds')} data-r={rounds}>
          {(['one_round', 'two_round'] as const).map((r) => (
            <button
              key={r}
              role="radio"
              type="button"
              aria-checked={roundMode === r}
              tabIndex={roundMode === r ? 0 : -1}
              disabled={busy}
              onClick={() => setRoundMode(r)}
              onKeyDown={(e) => {
                if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
                e.preventDefault();
                setRoundMode(r === 'one_round' ? 'two_round' : 'one_round');
                e.currentTarget.parentElement?.querySelector<HTMLButtonElement>('[tabindex="-1"]')?.focus();
              }}
            >
              {t('peerReview.rounds.' + r)}
            </button>
          ))}
        </div>
      </div>
      <footer className="ftr">
        <span aria-live="polite" className={count < 2 ? 'warn' : ''}>
          {count < 2
            ? t('peerReview.setup.minimum')
            : t(configure ? 'peerReview.drawer.builtin' : 'peerReview.setup.calls', {
                total: estimatePeerReviewCalls(count, roundMode),
                seats: count,
                rounds,
              })}
        </span>
        <button
          type="button"
          className="pr-submit rounded-[8px]"
          disabled={busy || count < 2}
          onClick={() => void save()}
        >
          {t(
            configure
              ? 'peerReview.drawer.save'
              : creating
                ? 'peerReview.setup.create'
                : 'peerReview.setup.link',
          )}
        </button>
      </footer>
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
