import { useMemo, useState } from 'react';

import { DownloadIcon } from '@/components/icons';

export type LiteratureCandidateAccessMode = 'open' | 'school_login';

export interface LiteratureTopicCandidate {
  id: string;
  title: string;
  authors: string;
  year?: number | string | null;
  journal?: string;
  access: LiteratureCandidateAccessMode;
  defaultChecked?: boolean;
}

export interface LiteratureTopicSelectCardProps {
  candidates: readonly LiteratureTopicCandidate[];
  onDownloadSelected: (selectedIds: string[]) => void;
  submitting?: boolean;
  className?: string;
}

/**
 * Slice 2B: Topic-search candidate selection card.
 * Displays ONLY title, authors, year, journal, and access mode, with a single
 * primary CTA button "下载 N 篇" tracking the selected count.
 */
export function LiteratureTopicSelectCard({
  candidates,
  onDownloadSelected,
  submitting = false,
  className,
}: LiteratureTopicSelectCardProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(candidates.filter((c) => c.defaultChecked).map((c) => c.id)),
  );

  const activeSelectedIds = useMemo(
    () => candidates.filter((c) => selectedIds.has(c.id)).map((c) => c.id),
    [candidates, selectedIds],
  );
  const pickedCount = activeSelectedIds.length;

  const toggleCandidate = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  return (
    <section
      aria-label="候选论文列表"
      data-testid="literature-topic-select-card"
      className={`overflow-hidden rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xs ${className ?? ''}`}
    >
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
        <span className="text-sm font-semibold text-[var(--ink)]">
          候选论文（{candidates.length} 篇）
        </span>
        <span className="text-xs tabular-nums text-[var(--ink-muted)]">
          已勾选 {pickedCount} 篇
        </span>
      </div>

      <div className="divide-y divide-[var(--line-subtle)]">
        {candidates.map((candidate) => {
          const checked = selectedIds.has(candidate.id);
          const metaParts = [
            candidate.authors,
            candidate.year != null && String(candidate.year).trim() ? String(candidate.year) : null,
            candidate.journal?.trim() || null,
          ].filter(Boolean);
          const needsLogin = candidate.access === 'school_login';

          return (
            <label
              key={candidate.id}
              className="flex cursor-pointer items-start gap-3 px-4 py-3 transition-colors hover:bg-[var(--hover-bg)]"
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={() => toggleCandidate(candidate.id)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex items-start justify-between gap-3">
                  <span className="text-sm font-medium leading-snug text-[var(--ink)]">
                    {candidate.title}
                  </span>
                  <span
                    className={`inline-flex h-5 shrink-0 items-center rounded-md px-2 text-xs font-medium whitespace-nowrap ${
                      needsLogin
                        ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent-warm)]'
                        : 'bg-[var(--paper-inset)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {needsLogin ? '需学校登录' : '开放全文'}
                  </span>
                </div>
                <span className="text-xs text-[var(--ink-muted)]">{metaParts.join(' · ')}</span>
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] px-4 py-2.5">
        <span className="text-xs text-[var(--ink-muted)]">勾选后直接下载全文至当前工作区</span>
        <button
          type="button"
          data-testid="literature-topic-download-btn"
          disabled={pickedCount === 0 || submitting}
          onClick={() => onDownloadSelected(activeSelectedIds)}
          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-3 text-sm font-medium tabular-nums text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <DownloadIcon className="h-3.5 w-3.5" />
          <span>下载 {pickedCount} 篇</span>
        </button>
      </div>
    </section>
  );
}
