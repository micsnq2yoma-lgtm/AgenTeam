import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  isProjectItemOverdue,
  type ProjectItem,
} from '../../../shared/types/projectManagement';
import { getStatusMeta } from './ProjectGanttView';

export interface DecisionCardStackProps {
  items: readonly ProjectItem[];
  activeItemId: string | null;
  onSelectItemId: (id: string) => void;
  canOpenSession: (item: ProjectItem) => boolean;
  canDeliverDecision: (item: ProjectItem) => boolean;
  onOpenSession: (item: ProjectItem) => void;
  onSubmitDecision: (item: ProjectItem, replyText: string) => Promise<void>;
  onAfterDecisionExit: (item: ProjectItem) => void;
}

const SHATTER_COLS = 4;
const SHATTER_ROWS = 5;
const SHATTER_DURATION_MS = 480;
const REDUCED_EXIT_MS = 160;
const STAMP_DELAY_MS = 80;

interface ShatterShardSpec {
  row: number;
  col: number;
  clipPath: string;
  dx: number;
  dy: number;
  rotate: number;
  delay: number;
}

/**
 * Extract structured single-choice options when blockerNote lists numbered or lettered choices
 * (e.g. "A. ...", "1. ...", "方案A：..."). Returns [] unless at least 2 distinct options are present.
 */
export function extractDecisionOptions(blockerNote?: string): string[] {
  if (!blockerNote?.trim()) return [];
  const lines = blockerNote
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const options: string[] = [];
  const optionRe = /^(?:(?:方案|选项)\s*[A-Za-z0-9]|[A-D]|[1-5])[\s.、:：)\]-]+\s*(.+)$/;
  for (const line of lines) {
    const match = optionRe.exec(line);
    if (match?.[1]?.trim()) {
      options.push(line);
    }
  }
  return options.length >= 2 ? options.slice(0, 5) : [];
}

/**
 * Build deterministic 4x5=20 irregular warm-paper polygon shards matching the finalized prototype.
 */
export function buildShatterShards(cols = SHATTER_COLS, rows = SHATTER_ROWS): ShatterShardSpec[] {
  const vertices: { x: number; y: number }[][] = [];
  for (let r = 0; r <= rows; r += 1) {
    const rowVerts: { x: number; y: number }[] = [];
    for (let c = 0; c <= cols; c += 1) {
      const bx = (c / cols) * 100;
      const by = (r / rows) * 100;
      const interiorX = c > 0 && c < cols;
      const interiorY = r > 0 && r < rows;
      const jx = interiorX ? Math.sin(r * 3.1 + c * 5.7) * 4.8 : 0;
      const jy = interiorY ? Math.cos(r * 4.3 + c * 2.9) * 4.2 : 0;
      rowVerts.push({ x: bx + jx, y: by + jy });
    }
    vertices.push(rowVerts);
  }

  const shards: ShatterShardSpec[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const tl = vertices[r][c];
      const tr = vertices[r][c + 1];
      const br = vertices[r + 1][c + 1];
      const bl = vertices[r + 1][c];
      const clipPath = `polygon(${tl.x.toFixed(1)}% ${tl.y.toFixed(1)}%, ${tr.x.toFixed(1)}% ${tr.y.toFixed(1)}%, ${br.x.toFixed(1)}% ${br.y.toFixed(1)}%, ${bl.x.toFixed(1)}% ${bl.y.toFixed(1)}%)`;
      const cx = (c + 0.5) / cols;
      const cy = (r + 0.5) / rows;
      const dx = 36 + cx * 74 + Math.sin(r * 2.7 + c * 4.1) * 18;
      const dy = -(26 + (1 - cy) * 64) + Math.cos(r * 3.3 + c * 1.9) * 14;
      const rotate = (cx - 0.35) * 28 + Math.sin(r * 5.1 + c * 2.3) * 12;
      const delay = r * 12 + c * 10;
      shards.push({ row: r, col: c, clipPath, dx, dy, rotate, delay });
    }
  }
  return shards;
}

const SHATTER_SHARDS = buildShatterShards();

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export const DecisionCardStack = memo(function DecisionCardStack({
  items,
  activeItemId,
  onSelectItemId,
  canOpenSession,
  canDeliverDecision,
  onOpenSession,
  onSubmitDecision,
  onAfterDecisionExit,
}: DecisionCardStackProps) {
  const { t } = useTranslation('task');

  const activeIndex = useMemo(() => {
    if (items.length === 0) return -1;
    if (activeItemId) {
      const idx = items.findIndex((item) => item.id === activeItemId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [activeItemId, items]);

  const activeItem = activeIndex >= 0 ? items[activeIndex] : null;

  const [selectedOption, setSelectedOption] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [stamped, setStamped] = useState(false);
  const [reducedExiting, setReducedExiting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const fxLayerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const activeAnimationsRef = useRef<Animation[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    const fxLayer = fxLayerRef.current;
    return () => {
      mountedRef.current = false;
      for (const anim of activeAnimationsRef.current) {
        try {
          anim.cancel();
        } catch {
          // ignore
        }
      }
      activeAnimationsRef.current = [];
      if (fxLayer) {
        fxLayer.replaceChildren();
      }
    };
  }, []);

  // Reset per-card input state when switching cards.
  const currentId = activeItem?.id ?? null;
  const prevIdRef = useRef<string | null>(currentId);
  useEffect(() => {
    if (prevIdRef.current !== currentId) {
      prevIdRef.current = currentId;
      setSelectedOption(null);
      setReplyDraft('');
      setSubmitError(null);
      setStamped(false);
      setReducedExiting(false);
    }
  }, [currentId]);

  const options = useMemo(
    () => extractDecisionOptions(activeItem?.blockerNote),
    [activeItem?.blockerNote],
  );

  const effectiveReply = useMemo(() => {
    const trimmed = replyDraft.trim();
    if (selectedOption && trimmed) {
      return `${selectedOption}\n${trimmed}`;
    }
    return selectedOption || trimmed;
  }, [replyDraft, selectedOption]);

  const handlePrev = useCallback(() => {
    if (items.length <= 1 || submitting) return;
    const prevIdx = (activeIndex - 1 + items.length) % items.length;
    onSelectItemId(items[prevIdx].id);
  }, [activeIndex, items, onSelectItemId, submitting]);

  const handleNext = useCallback(() => {
    if (items.length <= 1 || submitting) return;
    const nextIdx = (activeIndex + 1) % items.length;
    onSelectItemId(items[nextIdx].id);
  }, [activeIndex, items, onSelectItemId, submitting]);

  const runShatterExit = useCallback(async () => {
    const cardEl = cardRef.current;
    const fxLayer = fxLayerRef.current;
    const reduced = prefersReducedMotion();

    if (reduced || !cardEl || !fxLayer || typeof cardEl.animate !== 'function') {
      setReducedExiting(true);
      await sleepMs(REDUCED_EXIT_MS);
      if (mountedRef.current) {
        setReducedExiting(false);
      }
      return;
    }

    fxLayer.replaceChildren();
    const animations: Animation[] = [];

    for (const shardSpec of SHATTER_SHARDS) {
      const clone = cardEl.cloneNode(true) as HTMLElement;
      clone.removeAttribute('data-pm-decision-card');
      clone.setAttribute('aria-hidden', 'true');
      clone.setAttribute('data-pm-paper-shard', `${shardSpec.row}-${shardSpec.col}`);
      clone.classList.add('pm-paper-shard');
      clone.style.clipPath = shardSpec.clipPath;
      clone.style.visibility = 'visible';
      fxLayer.appendChild(clone);

      const anim = clone.animate(
        [
          { transform: 'translate3d(0, 0, 0) rotate(0deg) scale(1)', opacity: 1 },
          {
            transform: `translate3d(${shardSpec.dx.toFixed(1)}px, ${shardSpec.dy.toFixed(1)}px, 0) rotate(${shardSpec.rotate.toFixed(1)}deg) scale(0.88)`,
            opacity: 0,
          },
        ],
        {
          duration: SHATTER_DURATION_MS,
          delay: shardSpec.delay,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
          fill: 'forwards',
        },
      );
      animations.push(anim);
    }

    activeAnimationsRef.current = animations;
    cardEl.style.visibility = 'hidden';

    try {
      await Promise.all(
        animations.map((anim) => anim.finished.catch(() => undefined)),
      );
    } finally {
      activeAnimationsRef.current = [];
      fxLayer.replaceChildren();
      cardEl.style.visibility = '';
    }
  }, []);

  const canDeliverActive = activeItem ? canDeliverDecision(activeItem) : false;

  const handleSubmit = useCallback(async () => {
    if (!activeItem || !canDeliverActive || !effectiveReply || submitting) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      await onSubmitDecision(activeItem, effectiveReply);
      if (!mountedRef.current) return;

      setStamped(true);
      await sleepMs(STAMP_DELAY_MS);
      if (!mountedRef.current) return;

      await runShatterExit();
      if (!mountedRef.current) return;

      setStamped(false);
      setSelectedOption(null);
      setReplyDraft('');
      onAfterDecisionExit(activeItem);
    } catch (err) {
      if (mountedRef.current) {
        setSubmitError(
          err instanceof Error && err.message.trim()
            ? err.message
            : t('projectManagement.decisionSendError'),
        );
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }, [activeItem, canDeliverActive, effectiveReply, onAfterDecisionExit, onSubmitDecision, runShatterExit, submitting, t]);

  return (
    <aside
      data-pm-decision-stack
      aria-label={t('projectManagement.decisionQueue')}
      className="flex min-h-0 w-full shrink-0 flex-col lg:w-[376px]"
    >
      {/* Stack Header */}
      <div className="mb-2.5 flex items-center justify-between px-0.5">
        <div className="flex items-center gap-2">
          <span
            aria-hidden="true"
            className={`h-2 w-2 rounded-full ${
              items.length > 0 ? 'bg-[var(--accent)]' : 'bg-[var(--success)]'
            }`}
          />
          <h2 className="text-xs font-semibold text-[var(--ink)]">
            {t('projectManagement.decisionQueue')}
          </h2>
          {items.length > 0 && (
            <span
              data-pm-stack-counter
              className="text-xs font-medium tabular-nums text-[var(--ink-muted)]"
            >
              {activeIndex + 1} / {items.length}
            </span>
          )}
        </div>

        {items.length > 1 && (
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              aria-label={t('projectManagement.decisionPrev')}
              disabled={submitting}
              onClick={handlePrev}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--line-subtle)] bg-[var(--paper-elevated)] text-xs text-[var(--ink-secondary)] hover:border-[var(--line)] hover:text-[var(--ink)] disabled:opacity-45"
            >
              ‹
            </button>
            <button
              type="button"
              aria-label={t('projectManagement.decisionNext')}
              disabled={submitting}
              onClick={handleNext}
              className="inline-flex h-6 w-6 items-center justify-center rounded-md border border-[var(--line-subtle)] bg-[var(--paper-elevated)] text-xs text-[var(--ink-secondary)] hover:border-[var(--line)] hover:text-[var(--ink)] disabled:opacity-45"
            >
              ›
            </button>
          </div>
        )}
      </div>

      {/* Empty Queue State */}
      {!activeItem ? (
        <div
          data-pm-decision-empty
          className="flex min-h-[240px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--line)] bg-[var(--paper-elevated)] px-6 py-10 text-center"
        >
          <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--success)_14%,var(--paper-elevated))] text-sm font-semibold text-[var(--success)]">
            ✓
          </div>
          <div className="text-sm font-medium text-[var(--ink)]">
            {t('projectManagement.decisionEmptyTitle')}
          </div>
          <div className="text-xs text-[var(--ink-muted)]">
            {t('projectManagement.decisionEmptyHint')}
          </div>
        </div>
      ) : (
        <div className="pm-stack-stage pb-4">
          {items.length >= 3 && <div aria-hidden="true" className="pm-stack-back pm-stack-back-2" />}
          {items.length >= 2 && <div aria-hidden="true" className="pm-stack-back pm-stack-back-1" />}

          {/* Shatter FX overlay layer (temporary polygon shards mounted & cleaned here) */}
          <div ref={fxLayerRef} data-pm-shatter-layer className="pm-fx-layer" aria-hidden="true" />

          {/* Active Decision Card */}
          <div
            ref={cardRef}
            data-pm-decision-card={activeItem.id}
            data-pm-exit-mode={reducedExiting ? 'reduced' : undefined}
            className={`pm-decision-card flex flex-col gap-3.5 p-4 ${
              reducedExiting ? 'is-reduced-exit' : ''
            }`}
          >
            {stamped && (
              <span data-pm-decided-stamp className="pm-decided-stamp">
                {t('projectManagement.decisionStamped')}
              </span>
            )}

            {/* Meta Row */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="truncate rounded-md bg-[var(--paper-inset)] px-2 py-0.5 text-xs font-medium text-[var(--ink-secondary)]">
                  {activeItem.teamName}
                </span>
                {(() => {
                  const overdue = isProjectItemOverdue(activeItem);
                  const meta = getStatusMeta(activeItem.status, overdue, t);
                  return (
                    <span
                      className={`shrink-0 rounded-full border px-2 py-0.5 text-xs font-medium ${meta.badgeClass}`}
                    >
                      {meta.label}
                    </span>
                  );
                })()}
              </div>
              <span className="shrink-0 text-xs tabular-nums text-[var(--ink-muted)]">
                {activeItem.dueDate}
              </span>
            </div>

            {/* Title */}
            <h3 className="text-sm font-semibold leading-snug text-[var(--ink)]">
              {activeItem.title}
            </h3>

            {/* Blocker / Context */}
            {activeItem.blockerNote && (
              <div className="rounded-lg border border-[color-mix(in_srgb,var(--accent)_30%,var(--line-subtle))] bg-[var(--accent-warm-subtle)] px-3 py-2.5 text-xs leading-relaxed text-[var(--ink)]">
                {activeItem.blockerNote}
              </div>
            )}

            {/* Structured Single-Choice Options (when present) */}
            {options.length >= 2 && (
              <div
                role="radiogroup"
                aria-label={t('projectManagement.decisionOptionsLabel')}
                className="flex flex-col gap-1.5"
              >
                {options.map((option) => {
                  const checked = selectedOption === option;
                  return (
                    <button
                      key={option}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      disabled={submitting}
                      onClick={() => setSelectedOption((prev) => (prev === option ? null : option))}
                      className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-left text-xs transition-colors ${
                        checked
                          ? 'border-[var(--accent)] bg-[var(--accent-warm-subtle)] font-medium text-[var(--ink)]'
                          : 'border-[var(--line-subtle)] bg-[var(--paper)] text-[var(--ink-secondary)] hover:border-[var(--line)] hover:text-[var(--ink)]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`mt-0.5 h-3.5 w-3.5 shrink-0 rounded-full border ${
                          checked
                            ? 'border-[var(--accent)] bg-[var(--accent)] shadow-[inset_0_0_0_2px_var(--paper-elevated)]'
                            : 'border-[var(--line)] bg-transparent'
                        }`}
                      />
                      <span className="min-w-0 flex-1 leading-snug">{option}</span>
                    </button>
                  );
                })}
              </div>
            )}

            {/* Inline Reply Composer */}
            <div className="flex flex-col gap-2">
              <textarea
                data-pm-decision-input
                aria-label={t('projectManagement.decisionPlaceholder')}
                placeholder={t('projectManagement.decisionPlaceholder')}
                rows={3}
                disabled={submitting || !canDeliverActive}
                value={replyDraft}
                onChange={(e) => setReplyDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSubmit();
                  }
                }}
                className="w-full resize-none rounded-lg border border-[var(--line)] bg-[var(--paper)] px-3 py-2 text-xs leading-relaxed text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
              />

              {!canDeliverActive && (
                <div
                  role="status"
                  data-pm-decision-unavailable
                  className="rounded-lg border border-[var(--line-subtle)] bg-[var(--paper-inset)] px-2.5 py-1.5 text-xs text-[var(--ink-muted)]"
                >
                  {t('projectManagement.decisionNoLiveSession')}
                </div>
              )}

              {submitError && (
                <div
                  role="alert"
                  data-pm-decision-error
                  className="rounded-lg border border-[color-mix(in_srgb,var(--error)_40%,transparent)] bg-[var(--error-bg)] px-2.5 py-1.5 text-xs text-[var(--error)]"
                >
                  {submitError}
                </div>
              )}

              <div className="flex items-center justify-between gap-2 pt-0.5">
                {canOpenSession(activeItem) ? (
                  <button
                    type="button"
                    data-pm-open-session
                    disabled={submitting}
                    onClick={() => onOpenSession(activeItem)}
                    className="text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink)] disabled:opacity-45"
                  >
                    {t('projectManagement.openFullSession')}
                  </button>
                ) : (
                  <span />
                )}

                <button
                  type="button"
                  data-pm-decision-submit
                  disabled={submitting || !canDeliverActive || !effectiveReply}
                  onClick={() => void handleSubmit()}
                  className="inline-flex h-8 items-center justify-center rounded-lg bg-[var(--ink)] px-3.5 text-xs font-medium text-[var(--paper)] transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {submitting
                    ? t('projectManagement.decisionSending')
                    : t('projectManagement.decisionSend')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </aside>
  );
});
