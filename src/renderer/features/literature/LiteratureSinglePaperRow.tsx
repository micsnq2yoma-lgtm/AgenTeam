import { BookIcon, ChevronRightIcon } from '@/components/icons';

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
  const metaParts = [
    paper.authors,
    paper.year != null && String(paper.year).trim() ? String(paper.year) : null,
    paper.journal?.trim() || null,
    paper.savedDirLabel?.trim() || '已存入 papers/',
  ].filter(Boolean);

  return (
    <button
      type="button"
      data-testid="literature-single-paper-row"
      onClick={() => onOpenPaper?.(paper)}
      className={`flex w-full items-center gap-2.5 rounded-lg border border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2.5 text-left transition-colors hover:border-[var(--line-strong)] hover:bg-[var(--hover-bg)] ${className ?? ''}`}
    >
      <BookIcon className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-sm font-semibold text-[var(--ink)]">{paper.title}</span>
        <span className="truncate text-xs text-[var(--ink-muted)]">{metaParts.join(' · ')}</span>
      </div>
      <span className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-[var(--ink-secondary)]">
        <span>阅读全文</span>
        <ChevronRightIcon className="h-3.5 w-3.5" />
      </span>
    </button>
  );
}
