import './literatureCards.css';
import { useTranslation } from 'react-i18next';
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
  const { t } = useTranslation('chat', { keyPrefix: 'literatureCards' });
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
      aria-label={t('list')}
      data-testid="literature-topic-select-card"
      className={`literature-inline overflow-hidden rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[var(--theme-shadow-xs)] [overflow-wrap:anywhere] ${className ?? ''}`}
    >
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
        <span className="text-sm font-semibold text-[var(--ink)]">
          {t('candidates', { total: candidates.length })}
        </span>
        <span className="text-xs tabular-nums text-[var(--ink-muted)]">
          {t('selected', { pickedCount })}
        </span>
      </div>

      <div className="divide-y divide-[var(--line-subtle)] border-b border-[var(--line-subtle)]">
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
                disabled={submitting}
                onChange={() => toggleCandidate(candidate.id)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[var(--accent)]"
              />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <span className="min-w-0 flex-1 basis-40 text-sm font-medium leading-[1.4] text-[var(--ink)]">
                    {candidate.title}
                  </span>
                  <span
                    className={`inline-flex h-5 shrink-0 items-center rounded-md px-2 text-xs font-medium whitespace-nowrap ${
                      needsLogin
                        ? 'bg-[var(--accent-warm-subtle)] text-[var(--accent-warm)]'
                        : 'bg-[var(--paper-inset)] text-[var(--ink-secondary)]'
                    }`}
                  >
                    {needsLogin ? t('school') : t('open')}
                  </span>
                </div>
                <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">{metaParts.join(' · ')}</span>
              </div>
            </label>
          );
        })}
      </div>

      <div className="flex items-center justify-between gap-3 border-t border-[var(--line)] px-4 py-2.5">
        <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">{t('hint')}</span>
        <button
          type="button"
          data-testid="literature-topic-download-btn"
          disabled={pickedCount === 0 || submitting}
          onClick={() => onDownloadSelected(activeSelectedIds)}
          className="inline-flex shrink-0 h-8 items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--button-primary-bg)] px-3 text-sm font-medium tabular-nums text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          <DownloadIcon className="size-[15px]" />
          <span>{t('download', { count: pickedCount })}</span>
        </button>
      </div>
    </section>
  );
}
