import { useState, type ReactNode } from 'react';

import {
  BookIcon,
  CopyIcon,
  ExternalIcon,
  FolderIcon,
  MessageIcon,
  MoreIcon,
} from '@/components/icons';

export type LiteratureReaderMode = 'body' | 'pdf';

export interface LiteratureReaderPaper {
  id: string;
  title: string;
  shortTitle?: string;
  authors: string;
  year?: number | string | null;
  journal?: string;
  doi?: string;
  /** Structured body text (e.g. PMC JATS or PDF-converted markdown). */
  bodyText?: string;
  /** Origin label displayed subtly: "正文" for PMC or "由 PDF 转换". */
  bodyOriginLabel?: '正文' | '由 PDF 转换';
  /** Local PDF file name or path when PDF is available. */
  pdfFileName?: string;
  /** Optional custom PDF viewer slot rendered in PDF mode. */
  pdfSlot?: ReactNode;
  /** Exception status when fulltext is unavailable or requires review. */
  issueTag?: '仅摘要' | '请核对';
  issueReason?: string;
  /** Highlighted passage when opened via review citation click. */
  highlightedPassage?: {
    location: string;
    quote: string;
  };
}

export interface LiteraturePaperReaderProps {
  paper: LiteratureReaderPaper;
  defaultMode?: LiteratureReaderMode;
  onAskPaper?: (paper: LiteratureReaderPaper) => void;
  onCopyBibtex?: (paper: LiteratureReaderPaper) => void;
  onCopyRis?: (paper: LiteratureReaderPaper) => void;
  onAddToKnowledgeBase?: (paper: LiteratureReaderPaper) => void;
  onOpenExternal?: (paper: LiteratureReaderPaper) => void;
  onRetryDownload?: (paper: LiteratureReaderPaper) => void;
  className?: string;
}

/**
 * Slice 4A: Paper reading view.
 * - Shows "正文｜PDF" switcher ONLY when BOTH body text and PDF exist.
 * - Single primary toolbar button "问这篇论文"; secondary actions live in the overflow menu.
 * - Zero verification badges, journal metrics, or Zotero push controls.
 */
export function LiteraturePaperReader({
  paper,
  defaultMode = 'body',
  onAskPaper,
  onCopyBibtex,
  onCopyRis,
  onAddToKnowledgeBase,
  onOpenExternal,
  onRetryDownload,
  className,
}: LiteraturePaperReaderProps) {
  const hasBody = Boolean(paper.bodyText?.trim());
  const hasPdf = Boolean(paper.pdfFileName?.trim() || paper.pdfSlot);
  const hasBothModes = hasBody && hasPdf;

  const [selectedMode, setSelectedMode] = useState<LiteratureReaderMode>(defaultMode);
  const [menuOpen, setMenuOpen] = useState(false);

  const effectiveMode: LiteratureReaderMode = hasBothModes
    ? selectedMode
    : hasBody
      ? 'body'
      : 'pdf';

  const kickerParts = [
    paper.journal?.trim() || null,
    paper.year != null && String(paper.year).trim() ? String(paper.year) : null,
    paper.doi?.trim() ? `DOI: ${paper.doi.trim()}` : null,
    hasBody ? paper.bodyOriginLabel ?? '正文' : null,
  ].filter(Boolean);

  return (
    <div
      data-testid="literature-paper-reader"
      className={`flex h-full min-h-0 flex-col bg-[var(--paper)] ${className ?? ''}`}
    >
      {/* Toolbar */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--paper-elevated)] px-4">
        <div className="flex min-w-0 items-center gap-2.5">
          <BookIcon className="h-4 w-4 shrink-0 text-[var(--ink-secondary)]" />
          <span className="max-w-[300px] truncate text-sm font-semibold text-[var(--ink)]">
            {paper.shortTitle || paper.title}
          </span>

          {hasBothModes && (
            <div
              role="tablist"
              aria-label="阅读格式切换"
              data-testid="literature-reader-mode-switch"
              className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-inset)] p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === 'body'}
                onClick={() => setSelectedMode('body')}
                className={`h-6 rounded-md px-2 text-xs font-medium transition-colors ${
                  effectiveMode === 'body'
                    ? 'bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                正文
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveMode === 'pdf'}
                onClick={() => setSelectedMode('pdf')}
                className={`h-6 rounded-md px-2 text-xs font-medium transition-colors ${
                  effectiveMode === 'pdf'
                    ? 'bg-[var(--paper-elevated)] font-semibold text-[var(--ink)] shadow-xs'
                    : 'text-[var(--ink-muted)] hover:text-[var(--ink)]'
                }`}
              >
                PDF
              </button>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <button disabled={!onAskPaper}
            type="button"
            data-testid="literature-ask-paper-btn"
            onClick={() => onAskPaper?.(paper)}
            className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
          >
            <MessageIcon className="h-3.5 w-3.5" />
            <span>问这篇论文</span>
          </button>

          <div className="relative inline-flex">
            <button
              type="button"
              aria-label="更多论文操作"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((prev) => !prev)}
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
            >
              <MoreIcon className="h-4 w-4" />
            </button>

            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-20 mt-1 flex min-w-[168px] flex-col gap-0.5 rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
              >
                <button disabled={!onCopyBibtex}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onCopyBibtex?.(paper);
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <CopyIcon className="h-3.5 w-3.5" />
                  <span>复制 BibTeX 引用</span>
                </button>
                <button disabled={!onCopyRis}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onCopyRis?.(paper);
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <CopyIcon className="h-3.5 w-3.5" />
                  <span>复制 RIS 引用</span>
                </button>
                <button disabled={!onAddToKnowledgeBase}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onAddToKnowledgeBase?.(paper);
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <FolderIcon className="h-3.5 w-3.5" />
                  <span>加入知识库</span>
                </button>
                <button disabled={!onOpenExternal}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    onOpenExternal?.(paper);
                  }}
                  className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                >
                  <ExternalIcon className="h-3.5 w-3.5" />
                  <span>用其他应用打开</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6">
        {!hasBody && !hasPdf ? (
          <article className="mx-auto max-w-[680px] space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
              {paper.issueTag && (
                <span className="inline-flex h-5 items-center rounded-md bg-[var(--accent-warm-subtle)] px-2 text-xs font-medium text-[var(--accent-warm)]">
                  {paper.issueTag}
                </span>
              )}
              {paper.doi && <span className="font-mono">DOI: {paper.doi}</span>}
            </div>
            <h1 className="text-xl font-bold leading-snug text-[var(--ink)]">{paper.title}</h1>
            <div className="border-b border-[var(--line)] pb-4 text-xs text-[var(--ink-muted)]">
              {[paper.authors, paper.year, paper.journal].filter(Boolean).join(' · ')}
            </div>
            {paper.issueReason && (
              <div className="space-y-3 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-4 py-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                  />
                  <span>{paper.issueReason}</span>
                </div>
                <div className="flex items-center gap-2">
                  {onOpenExternal && (
                    <button
                      type="button"
                      onClick={() => onOpenExternal(paper)}
                      className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                    >
                      打开原文
                    </button>
                  )}
                  {onRetryDownload && (
                    <button
                      type="button"
                      onClick={() => onRetryDownload(paper)}
                      className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                    >
                      重试
                    </button>
                  )}
                </div>
              </div>
            )}
          </article>
        ) : effectiveMode === 'body' ? (
          <article className="mx-auto max-w-[680px] space-y-4">
            {kickerParts.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
                {kickerParts.join(' · ')}
              </div>
            )}
            <h1 className="text-xl font-bold leading-snug text-[var(--ink)]">{paper.title}</h1>
            <div className="border-b border-[var(--line)] pb-4 text-xs text-[var(--ink-muted)]">
              {paper.authors}
            </div>

            {paper.highlightedPassage && (
              <div
                data-testid="literature-reader-highlighted-passage"
                className="space-y-1.5 rounded-lg border-l-[3px] border-[var(--accent-warm)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex items-center justify-between text-xs font-semibold text-[var(--accent-warm)]">
                  <span>综述引用对应原文段落</span>
                  <span className="font-mono">{paper.highlightedPassage.location}</span>
                </div>
                <p className="text-sm leading-relaxed text-[var(--ink)]">
                  {paper.highlightedPassage.quote}
                </p>
              </div>
            )}

            <div className="space-y-3 whitespace-pre-wrap text-sm leading-relaxed text-[var(--ink-secondary)]">
              {paper.bodyText}
            </div>
          </article>
        ) : (
          <div
            data-testid="literature-reader-pdf-view"
            className="mx-auto max-w-[660px] overflow-hidden rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] shadow-xs"
          >
            <div className="flex h-9 items-center justify-between border-b border-[var(--line)] bg-[var(--paper-inset)] px-3.5 text-xs text-[var(--ink-muted)]">
              <span className="truncate font-mono">{paper.pdfFileName || `${paper.id}.pdf`}</span>
              <span>PDF 原文</span>
            </div>
            <div className="p-6">
              {paper.pdfSlot ?? (
                <div className="space-y-3">
                  <h2 className="text-base font-bold text-[var(--ink)]">{paper.title}</h2>
                  <p className="text-xs text-[var(--ink-muted)]">
                    {[paper.authors, paper.year, paper.journal].filter(Boolean).join(' · ')}
                  </p>
                  {paper.highlightedPassage && (
                    <div className="rounded-lg border-l-[3px] border-[var(--accent-warm)] bg-[var(--accent-warm-subtle)] px-3.5 py-3 text-sm text-[var(--ink)]">
                      {paper.highlightedPassage.quote}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
