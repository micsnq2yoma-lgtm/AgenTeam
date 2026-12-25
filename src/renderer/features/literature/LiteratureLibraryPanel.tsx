import { useMemo, useState } from 'react';

import { SearchIcon } from '@/components/icons';
import {
  isHiddenLiteratureInternalPath,
  type LiteratureLedgerEntry,
} from '../../../shared/literatureV2';

export type LiteratureLibraryFilter = 'all' | 'issues';

export interface LiteratureLibraryItem {
  id: string;
  title: string;
  authors: string;
  year?: number | string | null;
  journal?: string;
  doi?: string;
  localPdfPath?: string;
  localMdPath?: string;
  fulltextOrigin?: 'pmc_jats' | 'pdf_converted' | 'pdf_only';
  /** Exception flag: true when only abstract is available (displays "仅摘要"). */
  abstractOnly?: boolean;
  /** Exception flag: true when verification is unconfirmed/mismatch (displays "请核对"). */
  needsReview?: boolean;
  failureReason?: string;
}

export function ledgerEntryToLibraryItem(entry: LiteratureLedgerEntry): LiteratureLibraryItem {
  const hasFulltext = Boolean(entry.localPdfPath || entry.localMdPath);
  const abstractOnly = Boolean(entry.abstractOnly || !hasFulltext);
  const needsReview = entry.verificationStatus === 'unconfirmed';
  const shortAuthors =
    entry.authors.length > 2
      ? `${entry.authors.slice(0, 2).join(', ')} 等`
      : entry.authors.join(', ');

  return {
    id: entry.bibKey || entry.doi || entry.title,
    title: entry.title,
    authors: shortAuthors || '未知作者',
    year: entry.year,
    journal: entry.journal,
    doi: entry.doi,
    localPdfPath: entry.localPdfPath || undefined,
    localMdPath: entry.localMdPath || undefined,
    fulltextOrigin: entry.fulltextOrigin,
    abstractOnly,
    needsReview,
  };
}

export interface LiteratureLibraryPanelProps {
  items: readonly LiteratureLibraryItem[];
  activeItemId?: string | null;
  onSelectItem: (item: LiteratureLibraryItem) => void;
  className?: string;
}

function getExceptionTag(item: LiteratureLibraryItem): '请核对' | '仅摘要' | null {
  if (item.needsReview) return '请核对';
  if (item.abstractOnly) return '仅摘要';
  return null;
}

function isHiddenInternalItem(item: LiteratureLibraryItem): boolean {
  return (
    isHiddenLiteratureInternalPath(item.localPdfPath) ||
    isHiddenLiteratureInternalPath(item.localMdPath)
  );
}

/**
 * Slice 4A: Workspace "文献库" panel component.
 * - Search + two-way filter ("全部" | "需要处理").
 * - Each row has strictly two lines: title; authors · year · journal.
 * - Zero badges on normal fulltext items; only abnormal items display "仅摘要" or "请核对".
 */
export function LiteratureLibraryPanel({
  items,
  activeItemId,
  onSelectItem,
  className,
}: LiteratureLibraryPanelProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<LiteratureLibraryFilter>('all');

  const visibleItems = useMemo(
    () => items.filter((item) => !isHiddenInternalItem(item)),
    [items],
  );

  const issueCount = useMemo(
    () => visibleItems.filter((item) => getExceptionTag(item) !== null).length,
    [visibleItems],
  );

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return visibleItems.filter((item) => {
      if (filter === 'issues' && getExceptionTag(item) === null) {
        return false;
      }
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.authors.toLowerCase().includes(q) ||
        (item.journal ?? '').toLowerCase().includes(q) ||
        (item.doi ?? '').toLowerCase().includes(q)
      );
    });
  }, [filter, query, visibleItems]);

  return (
    <div
      data-testid="literature-library-panel"
      className={`flex h-full min-h-0 flex-col bg-[var(--paper)] ${className ?? ''}`}
    >
      <div className="space-y-2 border-b border-[var(--line-subtle)] px-3 py-2">
        <div className="relative">
          <SearchIcon className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--ink-subtle)]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索题名或作者"
            aria-label="搜索文献库"
            className="h-7 w-full rounded-lg border border-[var(--line-strong)] bg-[var(--paper)] pl-8 pr-2.5 text-xs text-[var(--ink)] placeholder:text-[var(--ink-subtle)] focus:border-[var(--focus-border)] focus:outline-none"
          />
        </div>

        <div role="group" aria-label="筛选文献" className="flex items-center gap-1.5">
          <button
            type="button"
            aria-pressed={filter === 'all'}
            onClick={() => setFilter('all')}
            className={`h-6 rounded-md px-2.5 text-xs tabular-nums transition-colors ${
              filter === 'all'
                ? 'bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                : 'bg-[var(--paper-inset)] text-[var(--ink-muted)] hover:text-[var(--ink)]'
            }`}
          >
            全部 {visibleItems.length}
          </button>
          <button
            type="button"
            aria-pressed={filter === 'issues'}
            onClick={() => setFilter('issues')}
            className={`h-6 rounded-md px-2.5 text-xs tabular-nums transition-colors ${
              filter === 'issues'
                ? 'bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                : 'bg-[var(--paper-inset)] text-[var(--ink-muted)] hover:text-[var(--ink)]'
            }`}
          >
            需要处理 {issueCount}
          </button>
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
        {filteredItems.length === 0 ? (
          <div className="py-8 text-center text-xs text-[var(--ink-muted)]">
            {visibleItems.length === 0 ? '当前工作区暂无已保存论文' : '没有匹配的论文'}
          </div>
        ) : (
          <div className="space-y-0.5">
            {filteredItems.map((item) => {
              const exceptionTag = getExceptionTag(item);
              const isActive = activeItemId === item.id;
              const subLine = [
                item.authors,
                item.year != null && String(item.year).trim() ? String(item.year) : null,
                item.journal?.trim() || null,
              ]
                .filter(Boolean)
                .join(' · ');

              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`literature-library-row-${item.id}`}
                  aria-current={isActive ? 'true' : undefined}
                  onClick={() => onSelectItem(item)}
                  className={`flex w-full flex-col gap-1 rounded-lg border px-3 py-2.5 text-left transition-colors ${
                    isActive
                      ? 'border-[var(--line-strong)] bg-[var(--paper-elevated)] shadow-xs'
                      : 'border-transparent hover:bg-[var(--hover-bg)]'
                  }`}
                >
                  <span
                    className={`line-clamp-2 text-sm leading-snug text-[var(--ink)] ${
                      isActive ? 'font-semibold' : 'font-medium'
                    }`}
                  >
                    {item.title}
                  </span>
                  <span className="flex items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
                    <span className="truncate">{subLine}</span>
                    {exceptionTag && (
                      <span
                        data-testid={`literature-library-tag-${item.id}`}
                        className="inline-flex h-5 shrink-0 items-center rounded-md bg-[var(--accent-warm-subtle)] px-2 text-xs font-medium text-[var(--accent-warm)]"
                      >
                        {exceptionTag}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
