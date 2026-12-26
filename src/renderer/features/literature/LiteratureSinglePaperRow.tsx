import { useTranslation } from 'react-i18next';
import { DocumentIcon, ChevronRightIcon } from '@/components/icons';

export interface LiteratureSinglePaperSummary {
  id: string;
  title: string;
  authors: string;
  year?: number | string | null;
  journal?: string;
  savedDirLabel?: string;
}

export interface LiteratureSinglePaperRowProps {
  paper: LiteratureSinglePaperSummary;
  onOpenPaper?: (paper: LiteratureSinglePaperSummary) => void;
  className?: string;
}

/**
 * Slice 2A: Default single-paper direct download inline entry rendered below
 * the agent's answer. Zero confirmation card, zero redundant button group.
 */
export function LiteratureSinglePaperRow({
  paper,
  onOpenPaper,
  className,
}: LiteratureSinglePaperRowProps) {
  const { t } = useTranslation('chat', { keyPrefix: 'literatureCards' });
  const metaParts = [
    paper.authors,
    paper.year != null && String(paper.year).trim() ? String(paper.year) : null,
    paper.journal?.trim() || null,
    paper.savedDirLabel?.trim() || t('saved'),
  ].filter(Boolean);

  return (
    <button
      type="button"
      data-testid="literature-single-paper-row"
      onClick={() => onOpenPaper?.(paper)}
      className={`flex w-full items-center gap-2.5 rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2.5 text-left transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)] ${className ?? ''}`}
    >
      <DocumentIcon className="size-[18px] shrink-0 text-[var(--ink-secondary)]" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate leading-[1.65] text-sm font-semibold text-[var(--ink)]">{paper.title}</span>
        <span className="truncate leading-[1.65] text-xs text-[var(--ink-muted)]">{metaParts.join(' · ')}</span>
      </div>
      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--ink-secondary)]">
        <span>{t('read')}</span>
        <ChevronRightIcon className="h-3.5 w-3.5" />
      </span>
    </button>
  );
}
