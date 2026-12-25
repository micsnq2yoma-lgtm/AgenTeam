import { ChevronLeftIcon } from '@/components/icons';

export interface LiteratureReviewCitation {
  id: string;
  paperId: string;
  label: string;
  paperTitle: string;
  authorsAndJournal: string;
  location: string;
  contextBefore?: string;
  highlightQuote: string;
  contextAfter?: string;
}

export type LiteratureReviewSegment =
  | { type: 'text'; text: string }
  | { type: 'citation'; citationId: string }
  | { type: 'unfound'; text?: string };

export interface LiteratureReviewSection {
  heading: string;
  segments: readonly LiteratureReviewSegment[];
}

export interface LiteratureCitedReviewViewProps {
  title: string;
  sections: readonly LiteratureReviewSection[];
  citations: Readonly<Record<string, LiteratureReviewCitation>>;
  activeCitationId?: string | null;
  onSelectCitation: (citation: LiteratureReviewCitation) => void;
  className?: string;
}

/**
 * Slice 4B: Cited literature review document view.
 * Inline citations ("作者 年份 · 页码") jump directly to the supporting original
 * passage; unsupported claims explicitly render "未在已下载论文中找到".
 */
export function LiteratureCitedReviewView({
  title,
  sections,
  citations,
  activeCitationId,
  onSelectCitation,
  className,
}: LiteratureCitedReviewViewProps) {
  return (
    <article
      aria-label="带出处文献综述"
      data-testid="literature-cited-review"
      className={`space-y-3.5 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-6 py-5 ${className ?? ''}`}
    >
      <h2 className="text-base font-bold leading-snug text-[var(--ink)]">{title}</h2>

      {sections.map((section, sIdx) => (
        <div key={section.heading || sIdx} className="space-y-1.5">
          {section.heading && (
            <h3 className="text-sm font-bold text-[var(--ink)]">{section.heading}</h3>
          )}
          <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">
            {section.segments.map((seg, idx) => {
              if (seg.type === 'text') {
                return <span key={idx}>{seg.text}</span>;
              }
              if (seg.type === 'unfound') {
                return (
                  <span
                    key={idx}
                    data-testid="literature-unfound-claim"
                    className="mx-0.5 inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-2 py-0.5 text-xs text-[var(--accent-warm)]"
                  >
                    <span
                      aria-hidden="true"
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent-warm)]"
                    />
                    <span>{seg.text || '未在已下载论文中找到'}</span>
                  </span>
                );
              }
              const cite = citations[seg.citationId];
              if (!cite) return null;
              const isActive = activeCitationId === cite.id;
              return (
                <button
                  key={idx}
                  type="button"
                  data-testid={`literature-cite-ref-${cite.id}`}
                  aria-pressed={isActive}
                  onClick={() => onSelectCitation(cite)}
                  className={`mx-0.5 inline-flex h-5 items-center rounded-md border px-1.5 align-baseline text-xs font-medium transition-colors ${
                    isActive
                      ? 'border-[var(--accent-warm)] bg-[var(--accent-warm)] font-semibold text-[var(--on-accent)]'
                      : 'border-[var(--line)] bg-[var(--paper-inset)] text-[var(--ink)] hover:border-[var(--accent-warm)] hover:bg-[var(--accent-warm-subtle)]'
                  }`}
                >
                  {cite.label}
                </button>
              );
            })}
          </p>
        </div>
      ))}
    </article>
  );
}

export interface LiteratureCitationTracePaneProps {
  citation: LiteratureReviewCitation;
  onBackToList?: () => void;
  onOpenFullReader?: (paperId: string) => void;
  className?: string;
}

/**
 * Slice 4B companion pane: displays the exact original passage highlighted
 * when a user clicks an inline review citation.
 */
export function LiteratureCitationTracePane({
  citation,
  onBackToList,
  onOpenFullReader,
  className,
}: LiteratureCitationTracePaneProps) {
  return (
    <div
      data-testid="literature-citation-trace-pane"
      className={`flex h-full min-h-0 flex-col bg-[var(--paper)] ${className ?? ''}`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--line)] bg-[var(--paper-elevated)] px-3 py-2">
        {onBackToList ? (
          <button
            type="button"
            onClick={onBackToList}
            className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
          >
            <ChevronLeftIcon className="h-3.5 w-3.5" />
            <span>文献列表</span>
          </button>
        ) : (
          <span className="text-xs font-semibold text-[var(--ink-secondary)]">原文溯源</span>
        )}
        {onOpenFullReader && (
          <button
            type="button"
            onClick={() => onOpenFullReader(citation.paperId)}
            className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
          >
            在中栏阅读全文
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3.5">
        <div className="space-y-1 border-b border-[var(--line)] pb-2.5">
          <div className="text-sm font-semibold leading-snug text-[var(--ink)]">
            {citation.paperTitle}
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
            <span className="truncate">{citation.authorsAndJournal}</span>
            <span className="shrink-0 font-mono">{citation.location}</span>
          </div>
        </div>

        {citation.contextBefore && (
          <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
            {citation.contextBefore}
          </p>
        )}

        <div
          data-testid="literature-trace-highlight"
          className="space-y-1.5 rounded-lg border-l-[3px] border-[var(--accent-warm)] bg-[var(--accent-warm-subtle)] px-3.5 py-3 text-sm leading-relaxed text-[var(--ink)]"
        >
          <div className="flex items-center justify-between text-xs font-semibold text-[var(--accent-warm)]">
            <span>综述引用对应原文段落</span>
            <span className="font-mono">{citation.location}</span>
          </div>
          <div>{citation.highlightQuote}</div>
        </div>

        {citation.contextAfter && (
          <p className="text-xs leading-relaxed text-[var(--ink-muted)]">
            {citation.contextAfter}
          </p>
        )}
      </div>
    </div>
  );
}
