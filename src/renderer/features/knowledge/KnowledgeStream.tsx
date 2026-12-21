import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import ConfirmDialog from '@/components/ConfirmDialog';
import { BookIcon, PlusIcon } from '@/components/icons';
import { useToast } from '@/components/Toast';
import { DropdownMenu, type DropdownMenuItem } from '@/components/ui/DropdownMenu';

import { CUSTOM_EVENTS } from '../../../shared/constants';
import { knowledgeClient, knowledgeErrorCode } from './knowledgeClient';
import type { KnowledgeBaseRecord, KnowledgeFeedId, KnowledgeStreamItem } from './types';
import { useKnowledgeChangeSubscription } from './useKnowledgeEvents';

type FeedFilter = 'all' | KnowledgeFeedId;

const FEED_FILTERS: FeedFilter[] = ['all', 'record', 'imported'];
const PAGE_SIZE = 30;

interface KnowledgeStreamProps {
  bases: KnowledgeBaseRecord[] | null;
  basesFailed: boolean;
  onRetryBases: () => void;
  onOpenKb: (kbId: string) => void;
  onCreateKb: () => void;
  /** The create form, shown above the stream while open. */
  createForm?: ReactNode;
}

function startOfDay(ms: number): number {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * The knowledge stream (design option A): every item across the pool and the
 * user's knowledge bases, newest first, grouped by day. The Rust Store is the
 * only authority; `knowledge:changed` refetches the first page.
 */
export default function KnowledgeStream({
  bases,
  basesFailed,
  onRetryBases,
  onOpenKb,
  onCreateKb,
  createForm,
}: KnowledgeStreamProps) {
  const { t, i18n } = useTranslation('launcher');
  const toast = useToast();
  const toastRef = useRef(toast);
  useLayoutEffect(() => {
    toastRef.current = toast;
  }, [toast]);

  const [feed, setFeed] = useState<FeedFilter>('all');
  const [items, setItems] = useState<KnowledgeStreamItem[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [pendingDismiss, setPendingDismiss] = useState<KnowledgeStreamItem | null>(null);
  const [busy, setBusy] = useState(false);

  const mounted = useRef(false);
  const loadSeq = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const showError = useCallback(
    (error: unknown) => {
      toastRef.current.error(
        t(`knowledge.errors.${knowledgeErrorCode(error)}`, {
          defaultValue: t('knowledge.errors.unknown'),
        }),
      );
    },
    [t],
  );

  const reload = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const page = await knowledgeClient.stream({
        feed: feed === 'all' ? undefined : feed,
        limit: PAGE_SIZE,
      });
      if (!mounted.current || loadSeq.current !== seq) return;
      setFailed(false);
      setItems(page.items);
      setNextCursor(page.nextCursor);
    } catch {
      if (mounted.current && loadSeq.current === seq) setFailed(true);
    }
  }, [feed]);

  useEffect(() => {
    setItems(null);
    void reload();
  }, [reload]);

  useKnowledgeChangeSubscription(() => {
    void reload();
  });

  const loadMore = async () => {
    if (!nextCursor || loadingMore) return;
    const seq = loadSeq.current;
    setLoadingMore(true);
    try {
      const page = await knowledgeClient.stream({
        cursor: nextCursor,
        feed: feed === 'all' ? undefined : feed,
        limit: PAGE_SIZE,
      });
      if (!mounted.current || loadSeq.current !== seq) return;
      setItems((current) => [...(current ?? []), ...page.items]);
      setNextCursor(page.nextCursor);
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setLoadingMore(false);
    }
  };

  const baseNames = useMemo(
    () => new Map((bases ?? []).map((base) => [base.id, base.name])),
    [bases],
  );

  const groups = useMemo(() => {
    const today = startOfDay(Date.now());
    const dayMs = 24 * 60 * 60 * 1000;
    const dayLabel = (day: number) => {
      if (day === today) return t('knowledge.stream.today');
      if (day === today - dayMs) return t('knowledge.stream.yesterday');
      return new Date(day).toLocaleDateString(i18n.language, {
        month: 'long',
        day: 'numeric',
        ...(new Date(day).getFullYear() !== new Date(today).getFullYear() ? { year: 'numeric' } : {}),
      });
    };
    const result: { day: number; label: string; items: KnowledgeStreamItem[] }[] = [];
    for (const item of items ?? []) {
      const day = startOfDay(item.occurredAtMs);
      const last = result[result.length - 1];
      if (last && last.day === day) last.items.push(item);
      else result.push({ day, label: dayLabel(day), items: [item] });
    }
    return result;
  }, [i18n.language, items, t]);

  const isPoolItem = (item: KnowledgeStreamItem) => item.feed !== 'imported';

  const open = (item: KnowledgeStreamItem) => {
    if (item.owner?.kind === 'record') {
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENTS.OPEN_RECORD, { detail: { recordId: item.owner.id } }),
      );
      return;
    }
    const kbId = item.inKbs[0];
    if (kbId) onOpenKb(kbId);
  };

  const run = async (action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    try {
      await action();
      await reload();
    } catch (error) {
      showError(error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const confirmDismiss = async () => {
    const target = pendingDismiss;
    if (!target) return;
    await run(() => knowledgeClient.dismissLibrarySource(target.sourceId));
    if (mounted.current) setPendingDismiss(null);
  };

  const menuFor = (item: KnowledgeStreamItem): DropdownMenuItem[][] => {
    if (!isPoolItem(item)) return [];
    const add = (bases ?? [])
      .filter((base) => !item.inKbs.includes(base.id))
      .map((base) => ({
        label: t('knowledge.stream.addTo', { name: base.name }),
        onClick: () => void run(() => knowledgeClient.pinSource(base.id, item.sourceId)),
      }));
    const remove = (bases ?? [])
      .filter((base) => base.scope?.pinned?.includes(item.sourceId))
      .map((base) => ({
        label: t('knowledge.stream.removeFrom', { name: base.name }),
        onClick: () => void run(() => knowledgeClient.unpinSource(base.id, item.sourceId)),
      }));
    return [
      add,
      remove,
      [
        {
          label: t('knowledge.stream.dismiss'),
          danger: true,
          onClick: () => setPendingDismiss(item),
        },
      ],
    ];
  };

  const railButton = (active: boolean) =>
    `flex w-full items-center rounded-lg px-2.5 py-1.5 text-left text-sm transition-colors ${
      active
        ? 'bg-[var(--hover-bg)] font-medium text-[var(--ink)]'
        : 'text-[var(--ink-secondary)] hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]'
    }`;

  return (
    <div className="flex h-full min-h-0 w-full" data-testid="knowledge-stream">
      <nav
        aria-label={t('knowledge.title')}
        className="flex w-52 shrink-0 flex-col gap-5 overflow-y-auto border-r border-[var(--line)] px-3 py-5"
      >
        <section>
          <h2 className="px-2.5 pb-1.5 text-xs text-[var(--ink-muted)]">
            {t('knowledge.stream.feeds')}
          </h2>
          {FEED_FILTERS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={feed === value}
              data-feed-filter={value}
              onClick={() => setFeed(value)}
              className={railButton(feed === value)}
            >
              {t(`knowledge.stream.feed.${value}`)}
            </button>
          ))}
        </section>
        <section>
          <h2 className="px-2.5 pb-1.5 text-xs text-[var(--ink-muted)]">
            {t('knowledge.stream.bases')}
          </h2>
          {basesFailed ? (
            <button type="button" onClick={onRetryBases} className={railButton(false)}>
              {t('knowledge.retry')}
            </button>
          ) : (
            (bases ?? []).map((base) => (
              <button
                key={base.id}
                type="button"
                data-testid="knowledge-row"
                aria-label={t('knowledge.openLibrary', { name: base.name })}
                onClick={() => onOpenKb(base.id)}
                className={railButton(false)}
              >
                <span className="truncate">{base.name}</span>
              </button>
            ))
          )}
          <button
            type="button"
            onClick={onCreateKb}
            className="mt-1 flex w-full items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left text-xs text-[var(--ink-muted)] transition-colors hover:bg-[var(--hover-bg)] hover:text-[var(--ink)]"
          >
            <PlusIcon className="h-3.5 w-3.5" />
            {t('knowledge.create')}
          </button>
        </section>
      </nav>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
          <div className="mx-auto w-full max-w-3xl">
            {createForm}
            {failed ? (
              <div
                role="alert"
                className="rounded-xl border border-[var(--line)] p-6 text-center text-sm text-[var(--ink-muted)]"
              >
                <p>{t('knowledge.loadFailed')}</p>
                <button
                  type="button"
                  onClick={() => void reload()}
                  className="mt-3 rounded-lg bg-[var(--button-secondary-bg)] px-3 py-1.5 text-[var(--button-secondary-text)] transition-colors hover:bg-[var(--button-secondary-bg-hover)]"
                >
                  {t('knowledge.retry')}
                </button>
              </div>
            ) : items === null ? (
              <p className="py-10 text-center text-sm text-[var(--ink-muted)]" role="status">
                {t('knowledge.loading')}
              </p>
            ) : items.length === 0 ? (
              <div
                className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-[var(--line-strong)] px-6 py-14 text-center"
                data-testid="knowledge-empty"
              >
                <BookIcon className="h-8 w-8 text-[var(--ink-muted)]" />
                <p className="text-sm font-medium text-[var(--ink)]">{t('knowledge.stream.empty')}</p>
              </div>
            ) : (
              <div className="space-y-5">
                {groups.map((group) => (
                  <section key={group.day} aria-label={group.label}>
                    <h3 className="pb-2 text-xs text-[var(--ink-muted)]">{group.label}</h3>
                    <ul className="space-y-2">
                      {group.items.map((item) => {
                        const sections = menuFor(item).map((menuItems) => ({ items: menuItems }));
                        return (
                          <li
                            key={`${item.homeKbId}/${item.sourceId}`}
                            data-testid="knowledge-stream-item"
                            className="group flex items-center gap-3 rounded-xl border border-[var(--line)] bg-[var(--paper-elevated)] px-4 py-3 transition-colors hover:border-[var(--line-strong)]"
                          >
                            <span className="shrink-0 rounded-full border border-[var(--line)] px-2 py-0.5 text-xs text-[var(--ink-muted)]">
                              {t(`knowledge.stream.feed.${item.feed}`)}
                            </span>
                            <button
                              type="button"
                              onClick={() => open(item)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="truncate text-sm font-medium text-[var(--ink)] group-hover:text-[var(--accent)]">
                                {item.title}
                              </div>
                              <div className="mt-0.5 text-xs text-[var(--ink-muted)]">
                                {new Date(item.occurredAtMs).toLocaleTimeString(i18n.language, {
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </div>
                            </button>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {item.inKbs.slice(0, 2).map((kbId) => (
                                <span
                                  key={kbId}
                                  className="max-w-[9rem] truncate rounded-full bg-[var(--accent)]/10 px-2 py-0.5 text-xs text-[var(--accent)]"
                                >
                                  {baseNames.get(kbId) ?? ''}
                                </span>
                              ))}
                              {item.inKbs.length > 2 && (
                                <span className="text-xs text-[var(--ink-muted)]">
                                  +{item.inKbs.length - 2}
                                </span>
                              )}
                              {sections.length > 0 && (
                                <DropdownMenu
                                  sections={sections}
                                  disabled={busy}
                                  minWidth={180}
                                  title={t('knowledge.stream.more')}
                                />
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </section>
                ))}
                {nextCursor && (
                  <div className="flex justify-center pb-2">
                    <button
                      type="button"
                      onClick={() => void loadMore()}
                      disabled={loadingMore}
                      className="rounded-lg px-3 py-1.5 text-sm text-[var(--ink-secondary)] transition-colors hover:bg-[var(--hover-bg)] disabled:opacity-50"
                    >
                      {t('knowledge.stream.loadMore')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {pendingDismiss && (
        <ConfirmDialog
          title={t('knowledge.stream.dismissTitle', { name: pendingDismiss.title })}
          message={t('knowledge.stream.dismissMessage')}
          confirmText={t('knowledge.stream.dismiss')}
          cancelText={t('knowledge.cancel')}
          confirmVariant="danger"
          loading={busy}
          onConfirm={() => void confirmDismiss()}
          onCancel={() => {
            if (!busy) setPendingDismiss(null);
          }}
        />
      )}
    </div>
  );
}
