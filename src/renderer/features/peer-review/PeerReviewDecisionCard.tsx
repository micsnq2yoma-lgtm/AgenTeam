import { join } from '@tauri-apps/api/path';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PeerReviewCardPayload,
  PeerReviewDecisionAction,
  PeerReviewDraftRef,
} from '../../../shared/types/peer-review';

import {
  CheckCheckIcon,
  CheckIcon,
  ChevronRightIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TeamIcon,
  UndoIcon,
} from '@/components/icons';
import Markdown from '@/components/Markdown';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';
import { useNotifyRowLayoutChanged } from '@/context/ChatRowLayoutContext';
import { useFileAction } from '@/context/FileActionContext';
import { useTabApiOptional, useTabCoreStateOptional } from '@/context/TabContext';
import { getAgenteamDataDir } from '@/utils/appDataDir';

import {
  buildDecisionCardModel,
  decodeSelection,
  encodeSelection,
  type DecisionDimension,
} from './decisionCardModel';
import {
  createTabTransport,
  isPeerReviewConflict,
  peerReviewErrorMessage,
  submitPeerReviewDecision,
} from './peerReviewClient';
import { peerReviewRunStore, usePeerReviewRun } from './peerReviewRunStore';

const PRIMARY =
  'inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 text-sm font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-50';
const QUIET =
  'inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-sm font-medium text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50';
const DISCLOSURE =
  'inline-flex items-center gap-1 rounded-md text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)]';

function Chevron({ open }: { open: boolean }) {
  return (
    <ChevronRightIcon
      className={`size-3.5 shrink-0 transition-transform motion-reduce:transition-none ${open ? 'rotate-90' : ''}`}
    />
  );
}

/**
 * Standalone host-tallied decision card. Selections are submitted to the
 * review host, which alone notifies the main session; this card never sends a
 * chat message itself.
 */
export function PeerReviewDecisionCard({ payload: initial }: { payload: PeerReviewCardPayload }) {
  const { t } = useTranslation('chat');
  const fieldId = useId();
  const tabApi = useTabApiOptional();
  const tabCore = useTabCoreStateOptional();
  const fileAction = useFileAction();
  const notifyLayout = useNotifyRowLayoutChanged();

  const run = usePeerReviewRun(initial.runId);
  const payload = run?.cardPayload ?? initial;
  const model = useMemo(() => buildDecisionCardModel(payload, run), [payload, run]);

  const workspacePath = tabApi?.agentDir;
  const sessionId = run?.callerSessionId ?? tabCore?.sessionId;
  const cold = tabCore?.isColdReadOnlyPreview === true;

  const [picks, setPicks] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [amending, setAmending] = useState(false);
  const [showConsensus, setShowConsensus] = useState(false);
  const [showDrafts, setShowDrafts] = useState(false);
  const pendingSubmission = useRef<{ key: string; id: string } | null>(null);

  useEffect(() => {
    // The stored card can be older than the host's record, so always re-read once.
    void peerReviewRunStore.loadRun(initial.runId, workspacePath).catch(() => undefined);
  }, [initial.runId, workspacePath]);

  const decided = run?.phase === 'decided' && run.decisionState.status === 'decided';
  const open = !run || run.phase === 'wait_for_user';
  const canCommand = Boolean(workspacePath && sessionId);
  const editing = canCommand && (open || (decided && amending));

  const toggle = (value: boolean, set: (next: boolean) => void) => {
    notifyLayout(value ? 'expandable-container-collapse' : 'expandable-container-expand');
    set(!value);
  };

  const seatName = useCallback(
    (seatId: string) => {
      const known = run?.seats.find((seat) => seat.spec.seatId === seatId);
      if (known) return known.spec.displayName;
      const index = [...payload.participatingSeats, ...payload.absentSeats].indexOf(seatId);
      return index < 0
        ? t('peerReview.setup.lead')
        : t('peerReview.card.seat', { index: index + 1 });
    },
    [payload.absentSeats, payload.participatingSeats, run, t],
  );
  const seatNames = (ids: string[]) => ids.map(seatName).join(' + ');
  const seatIcon = (seatId: string) => {
    const spec = run?.seats.find((seat) => seat.spec.seatId === seatId)?.spec;
    return spec?.modelId ? (
      <ModelVendorIcon
        key={seatId}
        modelId={spec.modelId}
        modelName={spec.displayName}
        className="size-3.5 shrink-0"
      />
    ) : null;
  };

  const suspects = (run?.seats ?? []).filter(
    (seat) => seat.r1.blindSuspect || seat.r2?.blindSuspect,
  );
  const reduced =
    payload.absentSeats.length > 0 ||
    payload.consensusTier === 'reduced_panel' ||
    payload.consensusTier === 'single_fallback';
  const complete = model.dimensions.every((dimension) => picks[dimension.id]);
  const allRecommended =
    model.dimensions.length > 0 &&
    model.dimensions.every((dimension) => dimension.options.some((option) => option.recommended));

  const submit = async (action: PeerReviewDecisionAction) => {
    if (busy || !workspacePath || !sessionId) return;
    setBusy(true);
    setNotice(null);
    const resetAfterConflict = () => {
      pendingSubmission.current = null;
      setPicks({});
      setAmending(false);
      setNotice(t('peerReview.card.conflict'));
    };
    const reload = () => peerReviewRunStore.loadRun(initial.runId, workspacePath);
    try {
      const current = run ?? (await reload());
      if (!run && current.phase !== 'wait_for_user') {
        resetAfterConflict();
        return;
      }
      const revoke = action === 'revoke_before_consumption';
      const selections: Record<string, string> = {};
      if (!revoke) {
        for (const dimension of model.dimensions) {
          const option = dimension.options.find((item) => item.id === picks[dimension.id]);
          if (option) selections[dimension.id] = encodeSelection(option);
        }
      }
      const customNote = revoke ? undefined : note.trim() || undefined;
      // A retry after a lost response must be recognised as the same submission.
      const key = JSON.stringify([action, selections, customNote ?? '']);
      if (pendingSubmission.current?.key !== key) {
        pendingSubmission.current = { key, id: crypto.randomUUID() };
      }
      const request = {
        runId: initial.runId,
        expectedRevision: current.revision,
        submissionId: pendingSubmission.current.id,
        action,
        selections,
        ...(customNote ? { customNote } : {}),
      };
      const next =
        tabApi && !cold
          ? await submitPeerReviewDecision(createTabTransport(tabApi), request)
          : await peerReviewRunStore.withCompanion(
              initial.runId,
              sessionId,
              workspacePath,
              (transport) => submitPeerReviewDecision(transport, request),
            );
      pendingSubmission.current = null;
      setAmending(false);
      if (revoke) {
        setPicks({});
        setNote('');
      }
      peerReviewRunStore.follow(next, workspacePath);
    } catch (error) {
      if (isPeerReviewConflict(error)) {
        await reload().catch(() => undefined);
        resetAfterConflict();
      } else {
        setNotice(peerReviewErrorMessage(error, t('peerReview.failed')));
      }
    } finally {
      setBusy(false);
    }
  };

  const startAmending = () => {
    if (!run) return;
    const current: Record<string, string> = {};
    for (const dimension of model.dimensions) {
      const option = decodeSelection(dimension, run.decisionState.selections[dimension.id]);
      if (option) current[dimension.id] = option.id;
    }
    setPicks(current);
    setNote(run.decisionState.customNote ?? '');
    setNotice(null);
    setAmending(true);
  };

  const openDraft = async (draft: PeerReviewDraftRef) => {
    try {
      const path = await join(await getAgenteamDataDir(), draft.draftPath);
      fileAction?.openFileTarget({ scope: 'local', path });
    } catch (error) {
      setNotice(peerReviewErrorMessage(error, t('peerReview.failed')));
    }
  };

  const draftsOpen = showDrafts || payload.markdownFallback;
  const collapsedSummary = model.consensus.length > 0;
  const summary = model.summaryMarkdown && (
    <div className="text-sm">
      <Markdown compact>{model.summaryMarkdown}</Markdown>
    </div>
  );

  return (
    <section
      aria-label={t('peerReview.name')}
      data-testid="peer-review-decision-card"
      className="my-2 w-full min-w-0 overflow-hidden rounded-2xl border border-[var(--line)] bg-[var(--paper-elevated)] text-sm text-[var(--ink)]"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3">
        <TeamIcon className="size-4 shrink-0 text-[var(--accent)]" />
        <span className="font-medium">
          {t('peerReview.card.done', {
            seats: [
              seatNames(payload.participatingSeats),
              run ? t(`peerReview.roundsShort.${run.roundMode}`) : '',
            ]
              .filter(Boolean)
              .join(' · '),
          })}
        </span>
        {model.dimensions.length > 0 && (
          <span className="text-xs text-[var(--ink-muted)]">
            {t('peerReview.card.splitCount', { count: model.dimensions.length })}
          </span>
        )}
        {payload.draftRefs.length > 0 && !payload.markdownFallback && (
          <button
            type="button"
            aria-expanded={draftsOpen}
            onClick={() => toggle(showDrafts, setShowDrafts)}
            className={`${DISCLOSURE} ml-auto`}
          >
            {t(showDrafts ? 'peerReview.card.draftsHide' : 'peerReview.card.drafts')}
            <Chevron open={showDrafts} />
          </button>
        )}
      </header>

      {(reduced || suspects.length > 0) && (
        <div className="flex flex-wrap gap-x-4 gap-y-1 px-4 pb-3 text-xs text-[var(--ink-muted)]">
          {reduced && (
            <span className="inline-flex items-center gap-1">
              <ShieldCheckIcon className="size-3.5 shrink-0" />
              <span>{t('peerReview.card.blind')}</span>
            </span>
          )}
          {payload.absentSeats.length > 0 && (
            <span>{t('peerReview.card.absent', { names: seatNames(payload.absentSeats) })}</span>
          )}
          {suspects.length > 0 && (
            <span className="inline-flex items-center gap-1 text-[var(--warning)]">
              <ShieldAlertIcon className="size-3.5 shrink-0" />
              <span>
                {t('peerReview.card.blindSuspect', {
                  names: seatNames(suspects.map((seat) => seat.spec.seatId)),
                })}
              </span>
            </span>
          )}
        </div>
      )}

      {draftsOpen && payload.draftRefs.length > 0 && (
        <div className="flex flex-wrap gap-2 border-t border-[var(--line)] px-4 py-3">
          {payload.draftRefs.map((draft) => (
            <button
              key={`${draft.round}-${draft.seatId}`}
              type="button"
              disabled={!fileAction}
              onClick={() => void openDraft(draft)}
              className="rounded-md border border-[var(--line)] px-2 py-1 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] disabled:opacity-50"
            >
              {draft.round === 'synthesis'
                ? t('peerReview.card.draftRound.synthesis')
                : `${seatName(draft.seatId)} · ${t(`peerReview.card.draftRound.${draft.round}`)}`}
            </button>
          ))}
        </div>
      )}

      {collapsedSummary ? (
        <div className="border-t border-[var(--line)] px-4 py-3">
          <button
            type="button"
            aria-expanded={showConsensus}
            onClick={() => toggle(showConsensus, setShowConsensus)}
            className="flex w-full items-center gap-2 text-left"
          >
            <CheckCheckIcon className="size-4 shrink-0 text-[var(--success)]" />
            <span>
              {t(model.unanimousPanel ? 'peerReview.card.unanimous' : 'peerReview.card.consensus', {
                count: model.consensus.length,
              })}
            </span>
            <Chevron open={showConsensus} />
          </button>
          {showConsensus && (
            <div className="mt-3 space-y-3">
              <ul className="list-disc space-y-1 pl-5">
                {model.consensus.map((point, index) => (
                  <li key={index}>{point}</li>
                ))}
              </ul>
              {summary}
            </div>
          )}
        </div>
      ) : (
        summary && <div className="border-t border-[var(--line)] px-4 py-3">{summary}</div>
      )}

      {!(decided && !amending) &&
        model.dimensions.map((dimension, index) => (
          <DimensionCompare
            key={dimension.id}
            index={index}
            dimension={dimension}
            picked={picks[dimension.id]}
            seatNames={seatNames}
            seatIcon={seatIcon}
          />
        ))}

      {decided && !amending && run && (
        <div className="space-y-2 border-t border-[var(--line)] px-4 py-3">
          <div className="flex items-center gap-2 font-medium">
            <CheckIcon className="size-4 shrink-0 text-[var(--success)]" />
            <span>{t('peerReview.card.locked')}</span>
          </div>
          {model.dimensions.map((dimension) => {
            const value = run.decisionState.selections[dimension.id];
            const option = decodeSelection(dimension, value);
            return value ? (
              <div key={dimension.id} className="flex flex-wrap gap-x-2">
                <span className="text-[var(--ink-muted)]">{dimension.title}</span>
                <span className="font-medium">
                  {option ? `${option.id} ${option.label}`.trim() : value}
                </span>
              </div>
            ) : null;
          })}
          {run.decisionState.customNote && (
            <div className="flex flex-wrap gap-x-2">
              <span className="text-[var(--ink-muted)]">{t('peerReview.card.lockedNote')}</span>
              <span className="min-w-0 break-words">{run.decisionState.customNote}</span>
            </div>
          )}
          {canCommand &&
            (run.decisionState.consumed ? (
              <button type="button" disabled={busy} onClick={startAmending} className={QUIET}>
                {t('peerReview.card.amend')}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit('revoke_before_consumption')}
                className={QUIET}
              >
                <UndoIcon className="size-3.5" />
                {t(busy ? 'peerReview.card.submitting' : 'peerReview.card.revoke')}
              </button>
            ))}
        </div>
      )}

      {editing && (
        <div className="space-y-3 border-t border-[var(--line)] px-4 py-3">
          {model.dimensions.length > 0 && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {model.dimensions.map((dimension, index) => (
                <fieldset
                  key={dimension.id}
                  disabled={busy}
                  aria-label={dimension.title}
                  className="flex min-w-0 items-center gap-1.5"
                >
                  <span aria-hidden="true" className="text-xs text-[var(--ink-muted)]">
                    {t('peerReview.card.split', { index: index + 1 })}
                  </span>
                  {dimension.options.map((option) => (
                    <label
                      key={option.id}
                      className="cursor-pointer rounded-md border border-[var(--line)] px-2.5 py-1 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--line-strong)] has-checked:border-[var(--accent)] has-checked:bg-[var(--accent-warm-subtle)] has-checked:text-[var(--accent)] has-focus-visible:outline-2 has-focus-visible:outline-[var(--accent)]"
                    >
                      <input
                        type="radio"
                        name={`${fieldId}-${dimension.id}`}
                        aria-label={`${option.id} ${option.label}`.trim()}
                        checked={picks[dimension.id] === option.id}
                        onChange={() => {
                          setNotice(null);
                          setPicks((value) => ({ ...value, [dimension.id]: option.id }));
                        }}
                        className="sr-only"
                      />
                      {option.id}
                    </label>
                  ))}
                </fieldset>
              ))}
              {allRecommended && (
                <button
                  type="button"
                  disabled={busy}
                  className={DISCLOSURE}
                  onClick={() =>
                    setPicks(
                      Object.fromEntries(
                        model.dimensions.map((dimension) => [
                          dimension.id,
                          dimension.options.find((option) => option.recommended)?.id ?? '',
                        ]),
                      ),
                    )
                  }
                >
                  {t('peerReview.card.useRecommended')}
                </button>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={note}
              disabled={busy}
              aria-label={t('peerReview.card.note')}
              placeholder={t('peerReview.card.note')}
              onChange={(event) => setNote(event.target.value)}
              className="h-8 min-w-40 flex-1 rounded-lg border border-[var(--line)] bg-transparent px-2.5 text-sm outline-none transition-colors placeholder:text-[var(--ink-subtle)] focus:border-[var(--accent)]"
            />
            {amending && (
              <button
                type="button"
                disabled={busy}
                onClick={() => setAmending(false)}
                className={QUIET}
              >
                {t('peerReview.card.cancelAmend')}
              </button>
            )}
            <button
              type="button"
              disabled={busy || !complete}
              onClick={() => void submit(amending ? 'amend_after_consumption' : 'confirm')}
              className={PRIMARY}
            >
              {t(
                busy
                  ? 'peerReview.card.submitting'
                  : amending
                    ? 'peerReview.card.amend'
                    : 'peerReview.card.confirm',
              )}
            </button>
          </div>
        </div>
      )}

      {notice && (
        <p role="alert" className="border-t border-[var(--line)] px-4 py-2 text-xs text-[var(--error)]">
          {notice}
        </p>
      )}
    </section>
  );
}

function DimensionCompare({
  index,
  dimension,
  picked,
  seatNames,
  seatIcon,
}: {
  index: number;
  dimension: DecisionDimension;
  picked?: string;
  seatNames: (ids: string[]) => string;
  seatIcon: (seatId: string) => React.ReactNode;
}) {
  const { t } = useTranslation('chat');
  return (
    <div className="border-t border-[var(--line)] px-4 py-3">
      <div className="mb-2 flex items-center gap-2 font-medium">
        <span aria-hidden="true">{index + 1}.</span>
        <span className="min-w-0 break-words">{dimension.title}</span>
        {dimension.tied && (
          <span className="shrink-0 rounded-md bg-[var(--paper-inset)] px-1.5 py-0.5 text-xs font-normal text-[var(--ink-muted)]">
            {t('peerReview.card.tied')}
          </span>
        )}
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-2">
        {dimension.options.map((option) => (
          <div
            key={option.id}
            className={`min-w-0 rounded-xl border px-3 py-2.5 transition-colors ${
              picked === option.id
                ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)]'
                : 'border-[var(--line)]'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
              {option.stances.map((stance) => seatIcon(stance.seatId))}
              <span className="min-w-0 truncate">
                {option.stances.length > 0
                  ? t('peerReview.card.stance', {
                      names: seatNames(option.stances.map((stance) => stance.seatId)),
                    })
                  : t('peerReview.card.noStance')}
              </span>
              {option.recommended && (
                <span className="ml-auto shrink-0 text-[var(--accent)]">
                  {t('peerReview.card.recommended')}
                </span>
              )}
            </div>
            <div className="mt-1 break-words font-medium">
              {`${option.id} ${option.label}`.trim()}
            </div>
            {option.stances.map(
              (stance) =>
                stance.rationale && (
                  <p
                    key={stance.seatId}
                    className="mt-1 break-words text-xs text-[var(--ink-muted)]"
                  >
                    {stance.rationale}
                  </p>
                ),
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
