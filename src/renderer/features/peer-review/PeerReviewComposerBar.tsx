import { useTranslation } from 'react-i18next';

import type { PeerReviewRoundMode } from '../../../shared/types/peer-review';

import {
  CloseIcon,
  SlidersIcon,
  TeamIcon,
} from '@/components/icons';


import type { AdvisoryTeamCandidate } from './peerReviewConfig';

export interface PeerReviewComposerBarProps {
  candidate: AdvisoryTeamCandidate;
  roundMode: PeerReviewRoundMode;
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
  onConfigure,
  onDisarm,
}: PeerReviewComposerBarProps) {
  const { t } = useTranslation('chat');

  return (
    <div
      data-testid="peer-review-composer-bar"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 mb-1 rounded-full border border-[var(--line)] bg-[var(--paper-elevated)] px-3.5 py-1 text-xs text-[var(--ink)]"
    >
      <TeamIcon className="size-3.5 shrink-0 text-[var(--accent)]" />
      <span className="truncate text-[var(--ink-muted)]">
        {t('peerReview.chip.linked')}：{candidate.name}（{candidate.snapshot.seats.map(seat => seat.displayName.replace(/ 顾问$/, '')).join(' + ')} · {t(`peerReview.roundsShort.${roundMode}`)}）
      </span>
      <div className="ml-auto flex items-center gap-1">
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
