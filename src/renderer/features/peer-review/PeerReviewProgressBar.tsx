import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import type {
  PeerReviewRun,
  PeerReviewSeatAttemptState,
} from '../../../shared/types/peer-review';

import {
  AlertIcon,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  LoaderIcon,
  RefreshIcon,
} from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';

import { isPeerReviewExecuting } from './peerReviewRunStore';

export interface PeerReviewProgressBarProps {
  run: PeerReviewRun;
  cancelling?: boolean;
  resuming?: boolean;
  onCancel: (runId: string) => void;
  onResume?: (
    runId: string,
    mode: 'continue_synthesis' | 'retry_seat',
    retry?: { seatId?: string; target?: 'r1' | 'r2' | 'synthesis' },
  ) => void;
  onDismiss?: (runId: string) => void;
}

function activeAttemptForSeat(
  run: PeerReviewRun,
  seat: PeerReviewRun['seats'][number],
): { round: 'r1' | 'r2'; attempt: PeerReviewSeatAttemptState } {
  if (run.roundMode === 'two_round' && seat.r2 && run.phase !== 'round1_running') {
    return { round: 'r2', attempt: seat.r2 };
  }
  return { round: 'r1', attempt: seat.r1 };
}

/**
 * Single-line collapsible progress bar for an active, interrupted, failed, or
 * cancelled peer review run. Keeps the composer usable while the review runs
 * in the background and provides an independent `[取消]` control.
 */
export function PeerReviewProgressBar({
  run,
  cancelling = false,
  resuming = false,
  onCancel,
  onResume,
  onDismiss,
}: PeerReviewProgressBarProps) {
  const { t } = useTranslation('chat');
  const [expanded, setExpanded] = useState(false);

  const executing = isPeerReviewExecuting(run);
  const interrupted = run.phase === 'wait_for_user' && run.interruptedFrom != null;
  const terminalDismissable = run.phase === 'failed' || run.phase === 'cancelled';

  const completedSeats = run.seats.filter((seat) => {
    const { attempt } = activeAttemptForSeat(run, seat);
    return attempt.status === 'succeeded';
  }).length;

  const failedSeats = run.seats.filter((seat) => {
    const { attempt } = activeAttemptForSeat(run, seat);
    return attempt.status === 'failed' || attempt.status === 'interrupted';
  });

  return (
    <section
      aria-label={t('peerReview.name')}
      data-testid="peer-review-progress-bar"
      className="rounded-t-2xl border border-b-0 border-[var(--line)] bg-[var(--paper-elevated)] px-3.5 py-2 text-xs text-[var(--ink)]"
    >
      <div className="flex items-center gap-2">
        <button
          type="button"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
        >
          {executing ? (
            <LoaderIcon className="size-3.5 shrink-0 animate-spin text-[var(--accent)] motion-reduce:animate-none" />
          ) : run.phase === 'failed' || interrupted ? (
            <AlertIcon className="size-3.5 shrink-0 text-[var(--warning)]" />
          ) : (
            <CheckIcon className="size-3.5 shrink-0 text-[var(--ink-muted)]" />
          )}
          <span className="truncate font-medium">
            {t('peerReview.name')} · {t(`peerReview.progress.phases.${run.phase}`)}
          </span>
          {run.seats.length > 0 && (
            <span className="shrink-0 text-[var(--ink-muted)]">
              {completedSeats}/{run.seats.length}
            </span>
          )}
          <ChevronRightIcon
            className={`size-3.5 shrink-0 text-[var(--ink-muted)] transition-transform motion-reduce:transition-none ${
              expanded ? 'rotate-90' : ''
            }`}
          />
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {executing && (
            <button
              type="button"
              disabled={cancelling}
              onClick={() => onCancel(run.runId)}
              className="rounded-md border border-[var(--line)] px-2 py-0.5 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink)] disabled:opacity-50 motion-reduce:transition-none"
            >
              {t(cancelling ? 'peerReview.progress.cancelling' : 'peerReview.progress.cancel')}
            </button>
          )}

          {interrupted && onResume && (
            <button
              type="button"
              disabled={resuming}
              onClick={() => onResume(run.runId, 'continue_synthesis')}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--accent)] bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs font-medium text-[var(--accent)] transition-colors hover:opacity-90 disabled:opacity-50 motion-reduce:transition-none"
            >
              <RefreshIcon className="size-3" />
              <span>{t('peerReview.progress.continueSynthesis')}</span>
            </button>
          )}

          {terminalDismissable && onDismiss && (
            <button
              type="button"
              aria-label={t('peerReview.progress.dismiss')}
              onClick={() => onDismiss(run.runId)}
              className="inline-flex size-5 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] motion-reduce:transition-none"
            >
              <CloseIcon className="size-3" />
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-2 space-y-1.5 border-t border-[var(--line)] pt-2">
          {run.seats.map((seat) => {
            const { round, attempt } = activeAttemptForSeat(run, seat);
            return (
              <div
                key={seat.spec.seatId}
                className="flex flex-wrap items-center justify-between gap-2"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  {seat.spec.modelId && (
                    <ModelVendorIcon
                      modelId={seat.spec.modelId}
                      modelName={seat.spec.displayName}
                      className="size-3.5 shrink-0"
                    />
                  )}
                  <span className="truncate font-medium">{seat.spec.displayName}</span>
                  <span className="text-[var(--ink-muted)]">
                    {t(`peerReview.card.draftRound.${round}`)}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-[var(--ink-muted)]">
                    {t(`peerReview.progress.status.${attempt.status}`)}
                  </span>
                  {attempt.errorMessage && (
                    <span className="max-w-60 truncate text-[var(--error)]">
                      {attempt.errorMessage}
                    </span>
                  )}
                  {interrupted &&
                    onResume &&
                    failedSeats.some((item) => item.spec.seatId === seat.spec.seatId) && (
                      <button
                        type="button"
                        disabled={resuming}
                        onClick={() =>
                          onResume(run.runId, 'retry_seat', {
                            seatId: seat.spec.seatId,
                            target: round,
                          })
                        }
                        className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-xs text-[var(--accent)] hover:bg-[var(--hover-bg)] disabled:opacity-50"
                      >
                        {t('peerReview.progress.retrySeat', { name: seat.spec.displayName })}
                      </button>
                    )}
                </div>
              </div>
            );
          })}

          <div className="flex items-center justify-between gap-2 text-[var(--ink-muted)]">
            <span>{t('peerReview.progress.synthesis')}</span>
            <span>{t(`peerReview.progress.status.${run.synthesis.status}`)}</span>
          </div>
        </div>
      )}
    </section>
  );
}
