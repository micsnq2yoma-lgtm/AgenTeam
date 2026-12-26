import './literatureCards.css';
import { useTranslation } from 'react-i18next';
import { ChevronRightIcon } from '@/components/icons';

export interface LiteratureFloatingPillProps {
  /** Whether the corresponding chat download card is currently visible in viewport. */
  isCardVisible: boolean;
  /** Whether the task currently requires user action (login / disambiguation / confirmation). */
  needsUserAction: boolean;
  /** Short pill label, e.g. "6 篇论文等你登录". */
  label: string;
  /** Semantic color mode: waiting user uses `--accent-warm`; running uses `--status-running`. */
  tone?: 'waiting_user' | 'running';
  onJumpToCard: () => void;
  className?: string;
}

/**
 * Slice 3C: Conditional floating reminder pill.
 * Renders ONLY when the download card is scrolled out of view (or user switched
 * sessions) AND the task is waiting for user action. Never duplicates inline
 * action buttons; clicking returns directly to the card.
 */
export function LiteratureFloatingPill({
  isCardVisible,
  needsUserAction,
  label,
  tone = 'waiting_user',
  onJumpToCard,
  className,
}: LiteratureFloatingPillProps) {
  const { t } = useTranslation('chat', { keyPrefix: 'literatureCards' });
  if (isCardVisible || !needsUserAction) {
    return null;
  }

  const isRunningTone = tone === 'running';

  return (
    <button
      type="button"
      data-testid="literature-floating-pill"
      data-pill-tone={tone}
      aria-label={t('jump', { label })}
      onClick={onJumpToCard}
      className={`literature-inline inline-flex h-9 items-center gap-2 rounded-full border bg-[var(--paper-elevated)] px-3.5 text-xs font-semibold text-[var(--ink)] shadow-[var(--theme-shadow-md)] max-w-[calc(100%-3rem)] transition-colors ${
        isRunningTone
          ? 'border-[var(--status-running)] hover:bg-[var(--hover-bg)]'
          : 'border-[var(--accent-warm)] hover:bg-[var(--accent-warm-subtle)]'
      } ${className ?? ''}`}
    >
      <span
        aria-hidden="true"
        data-testid="literature-floating-pill-dot"
        className={`h-2 w-2 shrink-0 rounded-full ${
          isRunningTone ? 'bg-[var(--status-running)]' : 'bg-[var(--accent-warm)]'
        }`}
      />
      <span className="truncate tabular-nums">{label}</span>
      <ChevronRightIcon className="size-[13px] shrink-0 text-[var(--ink-muted)]" />
    </button>
  );
}
