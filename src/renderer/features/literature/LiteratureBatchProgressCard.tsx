import './literatureCards.css';
import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';

import { DownloadIcon, EditIcon, FolderIcon, MoreIcon } from '@/components/icons';
import {
  getLiteratureFailureDisplay,
  summarizeLiteratureJobCounts,
  type LiteratureJobItem,
  type LiteratureJobRecord,
} from '../../../shared/literatureV2';

export type LiteratureBrowserClaimPhase = 'idle' | 'ask_consent' | 'watching' | 'manual';

export interface LiteratureBatchProgressCardProps {
  job: LiteratureJobRecord;
  /** Whether the user has already granted one-time Downloads auto-claim consent. */
  hasDownloadsClaimConsent?: boolean;
  /** Count of papers automatically claimed from the Downloads folder so far. */
  claimedCount?: number;
  /** Most recently auto-claimed filename (display only). */
  lastClaimedFileName?: string;
  onResolveDisambiguation?: (itemId: string, candidateId: string | 'none') => void;
  onOpenSchoolLogin?: () => void;
  onOpenInUserBrowser?: () => void;
  onStopClaim?: () => void;
  onConfirmDownloadsClaim?: (allowAutoClaim: boolean) => void;
  onSkipLoginItems?: () => void;
  onRecheckLogin?: () => void;
  onWriteReview?: () => void;
  onOpenLibrary?: () => void;
  onExportBibtex?: () => void;
  onExportRis?: () => void;
  onAddToKnowledgeBase?: () => void;
  onIssueAction?: (
    item: LiteratureJobItem,
    action: 'retry' | 'login_institution' | 'open_original' | 'view_file',
  ) => void;
  className?: string;
}

function formatItemTitle(item: LiteratureJobItem): string {
  return item.title?.trim() || item.rawQuery;
}

function formatCandidateMeta(
  authors: readonly string[] | undefined,
  year: number | string | null | undefined,
  journal: string | undefined,
): string {
  const parts = [
    authors && authors.length > 0 ? authors.join(', ') : null,
    year != null && String(year).trim() ? String(year) : null,
    journal?.trim() || null,
  ].filter(Boolean);
  return parts.join(' · ');
}

function resolveFailureActions(
  item: LiteratureJobItem,
): readonly ('retry' | 'login_institution' | 'open_original' | 'view_file')[] {
  const code = item.failureCode ?? 'no_legal_free_fulltext';
  return getLiteratureFailureDisplay(code, {
    retryAfterIso: item.retryAfterIso,
  }).suggestedActions.slice(0, 2);
}

export function LiteratureBatchProgressCard({
  job,
  hasDownloadsClaimConsent = false,
  claimedCount = 0,
  lastClaimedFileName,
  onResolveDisambiguation,
  onOpenSchoolLogin,
  onOpenInUserBrowser,
  onStopClaim,
  onConfirmDownloadsClaim,
  onSkipLoginItems,
  onRecheckLogin,
  onWriteReview,
  onOpenLibrary,
  onExportBibtex,
  onExportRis,
  onAddToKnowledgeBase,
  onIssueAction,
  className,
}: LiteratureBatchProgressCardProps) {
  const { t } = useTranslation('chat', { keyPrefix: 'literatureCards' });
  const [ambigExpanded, setAmbigExpanded] = useState(false);
  const [loginListExpanded, setLoginListExpanded] = useState(false);
  const [browserClaimPhase, setBrowserClaimPhase] = useState<LiteratureBrowserClaimPhase>('idle');
  const [openMenu, setOpenMenu] = useState<'wait' | 'done' | null>(null);

  function menuKeys(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      setOpenMenu(null);
      event.currentTarget.querySelector('button')?.focus();
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:enabled'),
    );
    if (!items.length) return;
    event.preventDefault();
    const index = items.findIndex((button) => button === event.target);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : event.key === 'ArrowDown'
            ? index + 1
            : index <= 0
              ? items.length - 1
              : index - 1;
    items[next % items.length].focus();
  }

  const counts = useMemo(() => summarizeLiteratureJobCounts(job.items), [job.items]);

  const disambiguationItems = useMemo(
    () => job.items.filter((it) => it.status === 'disambiguation_needed'),
    [job.items],
  );
  const loginItems = useMemo(
    () => job.items.filter((it) => it.status === 'login_needed'),
    [job.items],
  );
  const rateLimitedItems = useMemo(
    () => job.items.filter((it) => it.status === 'rate_limited'),
    [job.items],
  );
  const failedItems = useMemo(() => job.items.filter((it) => it.status === 'failed'), [job.items]);

  const directActiveCount = counts.downloading + counts.queued;
  const directTotal = counts.completed + directActiveCount;
  const progressPct = counts.total > 0 ? Math.round((counts.completed / counts.total) * 100) : 0;

  const isCompleted = job.status === 'completed';
  const isWaitingUser =
    !isCompleted &&
    (job.status === 'waiting_user' ||
      (directActiveCount === 0 && (counts.loginNeeded > 0 || counts.disambiguationNeeded > 0)));

  const handleUseMyBrowser = () => {
    onOpenInUserBrowser?.();
    setBrowserClaimPhase(hasDownloadsClaimConsent ? 'watching' : 'ask_consent');
  };

  const handleConsentChoice = (allow: boolean) => {
    onConfirmDownloadsClaim?.(allow);
    setBrowserClaimPhase(allow ? 'watching' : 'manual');
  };

  if (isCompleted) {
    return (
      <section
        aria-label={t('done')}
        data-testid="literature-batch-card"
        data-job-status="completed"
        className={`literature-inline rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[var(--theme-shadow-xs)] [overflow-wrap:anywhere] ${className ?? ''}`}
      >
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--success)]"
            />
            <span className="tabular-nums">{t('stored', { n: counts.completed })}</span>
          </span>

          <div className="flex flex-wrap items-center gap-2">
            <button
              disabled={!onWriteReview}
              type="button"
              aria-label={t('reviewLabel')}
              data-testid="literature-write-review-btn"
              onClick={() => onWriteReview?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center gap-1.5 rounded-[var(--radius-control)] bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
            >
              <EditIcon className="h-3.5 w-3.5" />
              <span>{t('review')}</span>
            </button>
            <button
              disabled={!onOpenLibrary}
              type="button"
              data-testid="literature-open-library-btn"
              onClick={() => onOpenLibrary?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
            >
              {t('library')}
            </button>

            <div
              className="relative inline-flex"
              onBlur={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget)) setOpenMenu(null);
              }}
              onKeyDown={menuKeys}
            >
              <button
                type="button"
                aria-label={t('more')}
                aria-haspopup="menu"
                aria-expanded={openMenu === 'done'}
                onClick={() => setOpenMenu((prev) => (prev === 'done' ? null : 'done'))}
                className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                <MoreIcon className="h-4 w-4" />
              </button>
              {openMenu === 'done' && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-20 mt-1 flex min-w-[168px] flex-col gap-0.5 rounded-[var(--radius-card)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                >
                  <button
                    disabled={!onExportBibtex}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportBibtex?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 text-left text-xs leading-[1.55] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    <span>{t('bib')}</span>
                  </button>
                  <button
                    disabled={!onExportRis}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportRis?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 text-left text-xs leading-[1.55] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    <span>{t('ris')}</span>
                  </button>
                  <button
                    disabled={!onAddToKnowledgeBase}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onAddToKnowledgeBase?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-[var(--radius-control)] px-2.5 text-left text-xs leading-[1.55] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <FolderIcon className="h-3.5 w-3.5" />
                    <span>{t('knowledge')}</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {failedItems.length > 0 && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="text-xs leading-[1.55] font-semibold text-[var(--ink-secondary)] tabular-nums">
              {t('issues', { n: failedItems.length })}
            </div>
            <div className="divide-y divide-[var(--line-subtle)]">
              {failedItems.map((item) => {
                const actions = resolveFailureActions(item);
                return (
                  <div
                    key={item.itemId}
                    data-testid={`literature-issue-row-${item.itemId}`}
                    className="flex flex-wrap items-center justify-between gap-3 py-2"
                  >
                    <div className="flex min-w-0 flex-1 basis-40 flex-col gap-0.5">
                      <span className="truncate text-sm leading-[1.55] font-medium text-[var(--ink)]">
                        {formatItemTitle(item)}
                      </span>
                      <span className="text-xs leading-[1.55] text-[var(--ink-muted)]">
                        {item.failureMessage?.trim() ||
                          t(item.failureCode ?? 'no_legal_free_fulltext') +
                            (item.retryAfterIso ? ' · ' + item.retryAfterIso : '')}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {actions.map((act) => (
                        <button
                          key={act}
                          type="button"
                          onClick={() => onIssueAction?.(item, act)}
                          className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                        >
                          {t(act)}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={isWaitingUser ? (counts.loginNeeded ? t('waiting') : t('confirm')) : t('batch')}
      data-testid="literature-batch-card"
      data-job-status={isWaitingUser ? 'waiting_user' : 'running'}
      className={`literature-inline rounded-[var(--radius-card)] border border-[var(--line)] bg-[var(--paper-elevated)] shadow-[var(--theme-shadow-xs)] [overflow-wrap:anywhere] ${className ?? ''}`}
    >
      {/* Header */}
      <div className="flex min-h-11 items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
        <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
          <span
            aria-hidden="true"
            className={`h-2 w-2 shrink-0 rounded-full ${
              isWaitingUser ? 'bg-[var(--accent-warm)]' : 'bg-[var(--status-running)]'
            }`}
          />
          <span className="tabular-nums">
            {isWaitingUser && counts.loginNeeded > 0
              ? t('loginTitle', {
                  n: counts.completed,
                  login: counts.loginNeeded,
                })
              : isWaitingUser
                ? t('confirm')
                : t('running')}
          </span>
        </span>
        <span className="text-xs tabular-nums text-[var(--ink-muted)]">
          {directActiveCount > 0
            ? t('summary', {
                n: counts.completed,
                directTotal,
                total: counts.total,
              })
            : t('total', { total: counts.total })}
        </span>
      </div>

      {/* Progress bar */}
      <div className="border-b border-[var(--line-subtle)] px-4 pb-3">
        <div
          role="progressbar"
          aria-label={t('progress')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
          className="h-1 overflow-hidden rounded-full bg-[var(--usage-track)]"
        >
          <div
            className={`h-full rounded-full motion-safe:transition-[width] duration-200 ${
              isWaitingUser ? 'bg-[var(--accent-warm)]' : 'bg-[var(--status-running)]'
            }`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
      </div>

      <div className="divide-y divide-[var(--line-subtle)]">
        {/* Direct downloads summary */}
        {directTotal > 0 && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-h-7 items-center gap-2 text-sm text-[var(--ink)]">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  directActiveCount > 0 ? 'bg-[var(--status-running)]' : 'bg-[var(--success)]'
                }`}
              />
              <span className="tabular-nums">
                {directActiveCount > 0
                  ? t('direct', {
                      directTotal,
                      n: counts.completed,
                      directActiveCount,
                    })
                  : t('verified', { n: counts.completed })}
              </span>
            </div>
            {directActiveCount > 0 && (
              <span className="font-mono text-xs text-[var(--ink-muted)]">papers/</span>
            )}
          </div>
        )}

        {/* Disambiguation section (inline 2-choice + {t('neither')}, zero match %) */}
        {disambiguationItems.length > 0 && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-h-7 items-center gap-2 text-sm text-[var(--ink)]">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                />
                <span className="tabular-nums">
                  {t('matches', { n: disambiguationItems.length })}
                </span>
              </div>
              <button
                type="button"
                aria-expanded={ambigExpanded}
                onClick={() => setAmbigExpanded((prev) => !prev)}
                className="inline-flex h-7 shrink-0 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {ambigExpanded ? t('collapse') : t('choose')}
              </button>
            </div>

            {ambigExpanded && (
              <div className="space-y-2.5">
                {disambiguationItems.map((item) => (
                  <div
                    key={item.itemId}
                    data-testid={`literature-disambig-${item.itemId}`}
                    className="space-y-1.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3 py-2"
                  >
                    <div className="text-xs leading-[1.55] font-semibold text-[var(--ink-secondary)]">
                      {item.rawQuery}
                    </div>
                    <div className="space-y-1">
                      {(item.candidates ?? []).map((cand) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => onResolveDisambiguation?.(item.itemId, cand.id)}
                          className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--accent-warm)]"
                        >
                          <span
                            aria-hidden="true"
                            className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium leading-[1.38] text-[var(--ink)]">
                              {cand.title}
                            </span>
                            <span className="mt-0.5 block text-xs leading-[1.55] text-[var(--ink-muted)]">
                              {formatCandidateMeta(cand.authors, cand.year, cand.journal)}
                            </span>
                          </span>
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => onResolveDisambiguation?.(item.itemId, 'none')}
                        className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-1.5 text-left transition-colors hover:border-[var(--line-strong)]"
                      >
                        <span
                          aria-hidden="true"
                          className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium leading-[1.38] text-[var(--ink)]">
                            {t('neither')}
                          </span>
                          <span className="mt-0.5 block text-xs leading-[1.55] text-[var(--ink-muted)]">
                            {t('skipOne')}
                          </span>
                        </span>
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* School login merged row + browser auto-claim flow */}
        {loginItems.length > 0 && (
          <div className="px-4 py-3">
            {browserClaimPhase === 'ask_consent' ? (
              <div
                data-testid="literature-downloads-consent"
                className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                  />
                  <span>{t('ask')}</span>
                </div>
                <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">{t('scope')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(true)}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                  >
                    {t('allow')}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(false)}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('drag')}
                  </button>
                </div>
              </div>
            ) : browserClaimPhase === 'watching' || browserClaimPhase === 'manual' ? (
              <div
                data-testid={
                  browserClaimPhase === 'manual'
                    ? 'literature-manual'
                    : 'literature-downloads-watching'
                }
                className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-running)]"
                    />
                    <span className="tabular-nums">
                      {browserClaimPhase === 'manual'
                        ? t('manual')
                        : t('watch', {
                            claimedCount,
                            total: loginItems.length,
                          })}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onStopClaim?.();
                      setBrowserClaimPhase('idle');
                    }}
                    className="inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    {t('back')}
                  </button>
                </div>
                <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">
                  {browserClaimPhase === 'manual'
                    ? null
                    : lastClaimedFileName
                      ? t('copied', { lastClaimedFileName })
                      : t('save')}
                </p>
              </div>
            ) : (
              <div
                className={
                  isWaitingUser
                    ? 'space-y-2.5 rounded-[var(--radius-control)] border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3'
                    : 'space-y-2.5'
                }
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 text-sm font-semibold leading-[1.55] text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                    />
                    <span className="tabular-nums">{t('login', { n: loginItems.length })}</span>
                    <button
                      type="button"
                      aria-expanded={loginListExpanded}
                      onClick={() => setLoginListExpanded((prev) => !prev)}
                      className="rounded-md px-1.5 py-0.5 text-xs font-normal text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                    >
                      {loginListExpanded ? t('hide') : t('show')}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      disabled={!onOpenSchoolLogin}
                      type="button"
                      onClick={() => onOpenSchoolLogin?.()}
                      className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                    >
                      {t('login_institution')}
                    </button>
                    {isWaitingUser && (
                      <>
                        <button
                          disabled={!onOpenInUserBrowser}
                          type="button"
                          onClick={handleUseMyBrowser}
                          className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-[var(--radius-control)] border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                        >
                          {t('browser')}
                        </button>

                        <div
                          className="relative inline-flex"
                          onBlur={(event) => {
                            if (!event.currentTarget.contains(event.relatedTarget))
                              setOpenMenu(null);
                          }}
                          onKeyDown={menuKeys}
                        >
                          <button
                            type="button"
                            aria-label={t('options')}
                            aria-haspopup="menu"
                            aria-expanded={openMenu === 'wait'}
                            onClick={() => setOpenMenu((prev) => (prev === 'wait' ? null : 'wait'))}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-[var(--radius-control)] text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            <MoreIcon className="h-4 w-4" />
                          </button>
                          {openMenu === 'wait' && (
                            <div
                              role="menu"
                              className="absolute right-0 top-full z-20 mt-1 flex min-w-[148px] flex-col gap-0.5 rounded-[var(--radius-card)] border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                            >
                              <button
                                type="button"
                                disabled={!onSkipLoginItems} role="menuitem"
                                onClick={() => {
                                  setOpenMenu(null);
                                  onSkipLoginItems?.();
                                }}
                                className="disabled:opacity-50 flex h-8 w-full items-center rounded-[var(--radius-control)] px-2.5 text-left text-xs leading-[1.55] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                              >
                                {t('skip', { n: loginItems.length })}
                              </button>
                              <button
                                type="button"
                                disabled={!onRecheckLogin} role="menuitem"
                                onClick={() => {
                                  setOpenMenu(null);
                                  onRecheckLogin?.();
                                }}
                                className="disabled:opacity-50 flex h-8 w-full items-center rounded-[var(--radius-control)] px-2.5 text-left text-xs leading-[1.55] text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                              >
                                {t('check')}
                              </button>
                            </div>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {isWaitingUser && (
                  <p className="text-xs leading-[1.55] text-[var(--ink-secondary)]">{t('after')}</p>
                )}

                {loginListExpanded && (
                  <ul className="space-y-1 border-t border-[var(--line-subtle)] pt-2 text-xs leading-[1.55] text-[var(--ink-secondary)]">
                    {loginItems.map((it) => (
                      <li key={it.itemId} className="truncate">
                        · {formatItemTitle(it)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}

        {/* Publisher rate-limit cooldown notice */}
        {rateLimitedItems.length > 0 && (
          <div className="flex items-center gap-2 px-4 py-3 [&>span:last-child]:flex [&>span:last-child]:min-h-7 [&>span:last-child]:items-center text-sm text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
            />
            <span>
              {rateLimitedItems[0]?.retryAfterIso
                ? t('laterAt', {
                    n: rateLimitedItems.length,
                    time: rateLimitedItems[0].retryAfterIso,
                  })
                : t('later', { n: rateLimitedItems.length })}
            </span>
          </div>
        )}

        {/* Unavailable / failed summary while batch is still in progress */}
        {failedItems.length > 0 && (
          <div className="flex items-center gap-2 px-4 py-3 [&>span:last-child]:flex [&>span:last-child]:min-h-7 [&>span:last-child]:items-center text-sm text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--ink-faint)]"
            />
            <span className="tabular-nums">
              {failedItems.every((item) => item.failureCode === 'no_legal_free_fulltext')
                ? t('noFree', { n: failedItems.length })
                : t('failed', { n: failedItems.length })}
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
