import { useTranslation } from 'react-i18next';

import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import {
  CloseIcon,
  PinIcon,
  PinOffIcon,
  SlidersIcon,
  TeamIcon,
} from '@/components/icons';
import { ModelVendorIcon } from '@/components/ModelVendorIcon';

import type { AdvisoryTeamCandidate } from './peerReviewConfig';

export interface PeerReviewComposerBarProps {
  candidate: AdvisoryTeamCandidate;
  roundMode: PeerReviewRoundMode;
  pinned: boolean;
  onRoundModeChange: (next: PeerReviewRoundMode) => void;
  onPinnedChange: (next: boolean) => void;
  onConfigure: () => void;
  onDisarm: () => void;
}

/**
 * Compact attached capsule bar shown above the composer frame when peer review
 * is armed and a linked advisory team is reused.
 */
export function PeerReviewComposerBar({
  candidate,
  roundMode,
  pinned,
  onRoundModeChange,
  onPinnedChange,
  onConfigure,
  onDisarm,
}: PeerReviewComposerBarProps) {
  const { t } = useTranslation('chat');

  return (
    <div
      data-testid="peer-review-composer-bar"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-t-2xl border border-b-0 border-[var(--line)] bg-[var(--paper-elevated)] px-3.5 py-2 text-xs text-[var(--ink)]"
    >
      <TeamIcon className="size-3.5 shrink-0 text-[var(--accent)]" />
      <span className="font-medium">{t('peerReview.name')}</span>
      <span className="rounded-md bg-[var(--accent-warm-subtle)] px-1.5 py-0.5 text-[var(--accent)]">
        {t('peerReview.chip.linked')}
      </span>
      <span className="text-[var(--ink-muted)]">{candidate.name}</span>

      <span className="inline-flex items-center gap-1 text-[var(--ink-muted)]">
        {candidate.snapshot.seats.map((seat) =>
          seat.modelId ? (
            <ModelVendorIcon
              key={seat.seatId}
              modelId={seat.modelId}
              modelName={seat.displayName}
              className="size-3.5 shrink-0"
            />
          ) : null,
        )}
        <span>{t(`peerReview.diversity.${candidate.snapshot.panelDiversity}`)}</span>
      </span>

      <div className="ml-auto flex items-center gap-1">
        <button
          type="button"
          onClick={() =>
            onRoundModeChange(roundMode === 'two_round' ? 'one_round' : 'two_round')
          }
          className="rounded-md border border-[var(--line)] px-1.5 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:border-[var(--line-strong)] hover:text-[var(--ink)] motion-reduce:transition-none"
        >
          {t(`peerReview.roundsShort.${roundMode}`)}
        </button>

        <button
          type="button"
          aria-pressed={pinned}
          onClick={() => onPinnedChange(!pinned)}
          className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs transition-colors motion-reduce:transition-none ${
            pinned
              ? 'bg-[var(--accent-warm-subtle)] font-medium text-[var(--accent)]'
              : 'text-[var(--ink-muted)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
          }`}
        >
          {pinned ? <PinOffIcon className="size-3" /> : <PinIcon className="size-3" />}
          <span>{t(pinned ? 'peerReview.toggle.unpin' : 'peerReview.toggle.pin')}</span>
        </button>

        <button
          type="button"
          onClick={onConfigure}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] motion-reduce:transition-none"
        >
          <SlidersIcon className="size-3" />
          <span>{t('peerReview.chip.configure')}</span>
        </button>

        <button
          type="button"
          aria-label={t('peerReview.close')}
          onClick={onDisarm}
          className="inline-flex size-5 items-center justify-center rounded-md text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)] motion-reduce:transition-none"
        >
          <CloseIcon className="size-3" />
        </button>
      </div>
    </div>
  );
}
