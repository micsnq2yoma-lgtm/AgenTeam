import { useMemo, useState } from 'react';

import {
  DownloadIcon,
  EditIcon,
  FolderIcon,
  MoreIcon,
} from '@/components/icons';
import {
  getLiteratureFailureDisplay,
  summarizeLiteratureJobCounts,
  type LiteratureJobItem,
  type LiteratureJobRecord,
} from '../../../shared/literatureV2';

export type LiteratureBrowserClaimPhase = 'idle' | 'ask_consent' | 'watching';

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

const ACTION_LABELS: Record<'retry' | 'login_institution' | 'open_original' | 'view_file', string> =
  {
    retry: '重试',
    login_institution: '登录学校',
    open_original: '打开原文',
    view_file: '查看文件',
  };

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

function resolveFailureReason(item: LiteratureJobItem): string {
  if (item.failureMessage?.trim()) return item.failureMessage.trim();
  if (item.failureCode) {
    return getLiteratureFailureDisplay(item.failureCode, {
      retryAfterIso: item.retryAfterIso,
    }).message;
  }
  return getLiteratureFailureDisplay('no_legal_free_fulltext').message;
}

function resolveFailureActions(
  item: LiteratureJobItem,
): readonly ('retry' | 'login_institution' | 'open_original' | 'view_file')[] {
  const code = item.failureCode ?? 'no_legal_free_fulltext';
  return getLiteratureFailureDisplay(code, {
    retryAfterIso: item.retryAfterIso,
  }).suggestedActions.slice(0, 2);
}

/**
 * Slices 2C & 3: Unified batch paper download progress card.
 * - Direct-download papers run immediately without waiting on disambiguation or login.
 * - Disambiguation offers inline choice + "都不是" (never match percentages).
 * - Login-needed papers collapse into a single row with "登录学校" + "用我的浏览器打开"
 *   (including first-time Downloads folder auto-claim consent).
 * - Completed state displays "N 篇已入库", primary CTA "基于这些论文写综述", secondary
 *   "打开文献库", and itemized failure reasons with at most 2 actions per item.
 */
export function LiteratureBatchProgressCard({
  job,
  hasDownloadsClaimConsent = false,
  claimedCount = 0,
  lastClaimedFileName,
  onResolveDisambiguation,
  onOpenSchoolLogin,
  onOpenInUserBrowser,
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
  const [ambigExpanded, setAmbigExpanded] = useState(false);
  const [loginListExpanded, setLoginListExpanded] = useState(false);
  const [browserClaimPhase, setBrowserClaimPhase] = useState<LiteratureBrowserClaimPhase>('idle');
  const [openMenu, setOpenMenu] = useState<'wait' | 'done' | null>(null);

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
  const failedItems = useMemo(
    () => job.items.filter((it) => it.status === 'failed'),
    [job.items],
  );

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
    setBrowserClaimPhase('watching');
  };

  if (isCompleted) {
    return (
      <section
        aria-label="下载完成汇总"
        data-testid="literature-batch-card"
        data-job-status="completed"
        className={`rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xs ${className ?? ''}`}
      >
        <div className="flex min-h-11 flex-wrap items-center justify-between gap-3 border-b border-[var(--line)] px-4 py-2.5">
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--success)]"
            />
            <span className="tabular-nums">{counts.completed} 篇已入库</span>
          </span>

          <div className="flex items-center gap-2">
            <button disabled={!onWriteReview}
              type="button"
              data-testid="literature-write-review-btn"
              onClick={() => onWriteReview?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--button-primary-bg)] px-2.5 text-xs font-medium text-[var(--button-primary-text)] transition-colors hover:bg-[var(--button-primary-bg-hover)]"
            >
              <EditIcon className="h-3.5 w-3.5" />
              <span>基于这些论文写综述</span>
            </button>
            <button disabled={!onOpenLibrary}
              type="button"
              data-testid="literature-open-library-btn"
              onClick={() => onOpenLibrary?.()}
              className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
            >
              打开文献库
            </button>

            <div className="relative inline-flex">
              <button
                type="button"
                aria-label="更多操作"
                aria-expanded={openMenu === 'done'}
                onClick={() => setOpenMenu((prev) => (prev === 'done' ? null : 'done'))}
                className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
              >
                <MoreIcon className="h-4 w-4" />
              </button>
              {openMenu === 'done' && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-20 mt-1 flex min-w-[168px] flex-col gap-0.5 rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                >
                  <button disabled={!onExportBibtex}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportBibtex?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    <span>导出 BibTeX (.bib)</span>
                  </button>
                  <button disabled={!onExportRis}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onExportRis?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <DownloadIcon className="h-3.5 w-3.5" />
                    <span>导出 RIS (.ris)</span>
                  </button>
                  <button disabled={!onAddToKnowledgeBase}
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setOpenMenu(null);
                      onAddToKnowledgeBase?.();
                    }}
                    className="disabled:cursor-not-allowed disabled:opacity-50 flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                  >
                    <FolderIcon className="h-3.5 w-3.5" />
                    <span>加入知识库</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {failedItems.length > 0 && (
          <div className="space-y-2 px-4 py-3">
            <div className="text-xs font-semibold text-[var(--ink-secondary)] tabular-nums">
              {failedItems.length} 篇需要处理
            </div>
            <div className="divide-y divide-[var(--line-subtle)]">
              {failedItems.map((item) => {
                const actions = resolveFailureActions(item);
                return (
                  <div
                    key={item.itemId}
                    data-testid={`literature-issue-row-${item.itemId}`}
                    className="flex items-center justify-between gap-3 py-2"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-sm font-medium text-[var(--ink)]">
                        {formatItemTitle(item)}
                      </span>
                      <span className="text-xs text-[var(--ink-muted)]">
                        {resolveFailureReason(item)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {actions.map((act) => (
                        <button
                          key={act}
                          type="button"
                          onClick={() => onIssueAction?.(item, act)}
                          className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                        >
                          {ACTION_LABELS[act]}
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
      aria-label={isWaitingUser ? '等待学校登录' : '清单下载进度'}
      data-testid="literature-batch-card"
      data-job-status={isWaitingUser ? 'waiting_user' : 'running'}
      className={`rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] shadow-xs ${className ?? ''}`}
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
              ? `已完成 ${counts.completed} 篇 · ${counts.loginNeeded} 篇需要学校登录`
              : '正在下载'}
          </span>
        </span>
        <span className="text-xs tabular-nums text-[var(--ink-muted)]">
          {directActiveCount > 0
            ? `已完成 ${counts.completed} / ${directTotal} 篇直达论文 · 共 ${counts.total} 篇`
            : `共 ${counts.total} 篇`}
        </span>
      </div>

      {/* Progress bar */}
      <div className="border-b border-[var(--line-subtle)] px-4 pb-3 pt-2.5">
        <div
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progressPct}
          className="h-1 overflow-hidden rounded-full bg-[var(--usage-track)]"
        >
          <div
            className={`h-full rounded-full transition-[width] duration-200 ${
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
            <div className="flex items-center gap-2 text-sm text-[var(--ink)]">
              <span
                aria-hidden="true"
                className={`h-2 w-2 shrink-0 rounded-full ${
                  directActiveCount > 0 ? 'bg-[var(--status-running)]' : 'bg-[var(--success)]'
                }`}
              />
              <span className="tabular-nums">
                {directActiveCount > 0
                  ? `${directTotal} 篇直达论文正在后台下载（已入库 ${counts.completed} 篇，${directActiveCount} 篇进行中）`
                  : `${counts.completed} 篇直达论文已核对入库`}
              </span>
            </div>
            <span className="font-mono text-xs text-[var(--ink-muted)]">papers/</span>
          </div>
        )}

        {/* Disambiguation section (inline 2-choice + 都不是, zero match %) */}
        {disambiguationItems.length > 0 && (
          <div className="space-y-2.5 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm text-[var(--ink)]">
                <span
                  aria-hidden="true"
                  className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                />
                <span className="tabular-nums">
                  {disambiguationItems.length} 篇题名有多个匹配（点选即加入下载，不阻塞其他论文）
                </span>
              </div>
              <button
                type="button"
                aria-expanded={ambigExpanded}
                onClick={() => setAmbigExpanded((prev) => !prev)}
                className="inline-flex h-7 shrink-0 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
              >
                {ambigExpanded ? '收起' : '点选确认'}
              </button>
            </div>

            {ambigExpanded && (
              <div className="space-y-2.5">
                {disambiguationItems.map((item) => (
                  <div
                    key={item.itemId}
                    data-testid={`literature-disambig-${item.itemId}`}
                    className="space-y-2 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] p-3"
                  >
                    <div className="text-xs font-semibold text-[var(--ink-secondary)]">
                      {item.rawQuery}
                    </div>
                    <div className="space-y-1.5">
                      {(item.candidates ?? []).map((cand) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => onResolveDisambiguation?.(item.itemId, cand.id)}
                          className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-2 text-left transition-colors hover:border-[var(--accent-warm)]"
                        >
                          <span
                            aria-hidden="true"
                            className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block text-sm font-medium leading-snug text-[var(--ink)]">
                              {cand.title}
                            </span>
                            <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">
                              {formatCandidateMeta(cand.authors, cand.year, cand.journal)}
                            </span>
                          </span>
                        </button>
                      ))}
                      <button
                        type="button"
                        onClick={() => onResolveDisambiguation?.(item.itemId, 'none')}
                        className="flex w-full items-start gap-2 rounded-md border border-[var(--line)] bg-[var(--paper-elevated)] px-2.5 py-2 text-left transition-colors hover:border-[var(--line-strong)]"
                      >
                        <span
                          aria-hidden="true"
                          className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border border-[var(--ink-muted)]"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium text-[var(--ink)]">
                            都不是
                          </span>
                          <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">
                            跳过此条，不加入下载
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
                className="space-y-2.5 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
                  <span
                    aria-hidden="true"
                    className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                  />
                  <span>自动认领下载文件夹里的新论文？</span>
                </div>
                <p className="text-xs text-[var(--ink-secondary)]">
                  仅在当前等待期间留意「下载」文件夹新增的 PDF 或 CAJ，核对题名后复制进工作区，不移动原文件。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(true)}
                    className="inline-flex h-7 items-center rounded-lg bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                  >
                    允许
                  </button>
                  <button
                    type="button"
                    onClick={() => handleConsentChoice(false)}
                    className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    我自己拖进来
                  </button>
                </div>
              </div>
            ) : browserClaimPhase === 'watching' ? (
              <div
                data-testid="literature-downloads-watching"
                className="space-y-2 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--status-running)]"
                    />
                    <span className="tabular-nums">
                      正在等待下载（已自动认领 {claimedCount} / {loginItems.length} 篇）
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setBrowserClaimPhase('idle')}
                    className="inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                  >
                    返回登录选项
                  </button>
                </div>
                <p className="text-xs text-[var(--ink-secondary)]">
                  {lastClaimedFileName
                    ? `已认领并核对入库：${lastClaimedFileName}。也可直接将 PDF 拖入此卡片。`
                    : '请在浏览器中保存 PDF 至「下载」文件夹，或直接将 PDF 拖入此卡片。'}
                </p>
              </div>
            ) : (
              <div className="space-y-2.5 rounded-lg border border-[var(--accent-warm-muted)] bg-[var(--accent-warm-subtle)] px-3.5 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-semibold text-[var(--ink)]">
                    <span
                      aria-hidden="true"
                      className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
                    />
                    <span className="tabular-nums">{loginItems.length} 篇需要学校登录</span>
                    <button
                      type="button"
                      aria-expanded={loginListExpanded}
                      onClick={() => setLoginListExpanded((prev) => !prev)}
                      className="rounded-md px-1.5 py-0.5 text-xs font-normal text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                    >
                      {loginListExpanded ? '收起篇目' : '展开篇目'}
                    </button>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <button disabled={!onOpenSchoolLogin}
                      type="button"
                      onClick={() => onOpenSchoolLogin?.()}
                      className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-lg bg-[var(--accent-warm)] px-2.5 text-xs font-medium text-[var(--on-accent)] transition-colors hover:bg-[var(--accent-warm-hover)]"
                    >
                      登录学校
                    </button>
                    <button disabled={!onOpenInUserBrowser}
                      type="button"
                      onClick={handleUseMyBrowser}
                      className="disabled:cursor-not-allowed disabled:opacity-50 inline-flex h-7 items-center rounded-lg border border-[var(--line)] bg-[var(--button-secondary-bg)] px-2.5 text-xs font-medium text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                    >
                      用我的浏览器打开
                    </button>

                    <div className="relative inline-flex">
                      <button
                        type="button"
                        aria-label="更多选项"
                        aria-expanded={openMenu === 'wait'}
                        onClick={() => setOpenMenu((prev) => (prev === 'wait' ? null : 'wait'))}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                      >
                        <MoreIcon className="h-4 w-4" />
                      </button>
                      {openMenu === 'wait' && (
                        <div
                          role="menu"
                          className="absolute right-0 top-full z-20 mt-1 flex min-w-[148px] flex-col gap-0.5 rounded-xl border border-[var(--line-strong)] bg-[var(--paper-elevated)] p-1 shadow-md"
                        >
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenu(null);
                              onSkipLoginItems?.();
                            }}
                            className="flex h-8 w-full items-center rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            跳过这 {loginItems.length} 篇
                          </button>
                          <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                              setOpenMenu(null);
                              onRecheckLogin?.();
                            }}
                            className="flex h-8 w-full items-center rounded-lg px-2.5 text-left text-xs text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
                          >
                            重新检查
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>

                <p className="text-xs text-[var(--ink-secondary)]">
                  登录一次后，同一出版商的论文将自动继续收取全文。
                </p>

                {loginListExpanded && (
                  <ul className="space-y-1 border-t border-[var(--line-subtle)] pt-2 text-xs text-[var(--ink-secondary)]">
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
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--accent-warm)]"
            />
            <span>
              {rateLimitedItems[0]?.retryAfterIso
                ? `${rateLimitedItems.length} 篇因出版商暂时限制了下载已暂停，预计 ${rateLimitedItems[0].retryAfterIso} 后自动继续`
                : `${rateLimitedItems.length} 篇因出版商暂时限制了下载已暂停，稍后自动继续`}
            </span>
          </div>
        )}

        {/* Unavailable / failed summary while batch is still in progress */}
        {failedItems.length > 0 && (
          <div className="flex items-center gap-2 px-4 py-3 text-xs text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-[var(--ink-faint)]"
            />
            <span className="tabular-nums">
              {failedItems.length} 篇暂未拿到全文（完成后可在下方逐条处理）
            </span>
          </div>
        )}
      </div>
    </section>
  );
}
