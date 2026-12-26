import { useDownloadClaim } from './useDownloadClaim';
import { useTranslation } from 'react-i18next';
import { copyPlainText } from '@/utils/clipboard';
import {
  lazy,
  Suspense,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useRef,
  type ReactNode,
} from 'react';
import * as api from '@/api/literatureV2';
import type { Message } from '@/types/chat';
import type {
  LiteratureJobRecord as Job,
  LiteratureLedgerEntry as Entry,
} from '../../../shared/literatureV2';
import {
  literatureResults,
  normalize,
  paperId,
  itemEntry,
  original,
  ris,
  paperPath,
} from './literatureResults';
import {
  LiteratureFloatingPill,
  LiteratureLibraryPanel,
  LiteraturePaperReader,
  LiteratureTopicSelectCard,
  LiteratureBatchProgressCard,
  LiteratureSinglePaperRow,
  LiteratureCitedReviewView,
  LiteratureCitationTracePane,
  ledgerEntryToLibraryItem,
} from './index';
import { openExternal } from '@/utils/openExternal';
import { useWorkspaceFileService } from '@/hooks/useWorkspaceFileService';

const PdfViewer = lazy(() => import('@/components/richdoc/PdfViewer'));

type Props = {
  workspace: string;
  session: string;
  enabled: boolean;
  refresh: number;
  messages: Message[];
  expand: () => void;
  jump: (id: string) => void;
  open: (paths: string[]) => void;
  children: ReactNode;
};
type View = {
  active?: string;
  paper?: string;
  review?: boolean;
  citation?: string;
};
function useHost(props: Props) {
  const { workspace, session, enabled, refresh, messages } = props;
  const [version, reload] = useState(0);
  const [state, set] = useState<{
    workspace: string;
    entries: Entry[];
    jobs: Job[];
    error?: boolean;
  }>();
  const [request, show] = useState<{
    workspace: string;
    session: string;
    view: View;
  }>();
  const [failure, fail] = useState(false);
  const submitting = useRef(false);
  const [busy, lock] = useState(false);
  const [hidden, hide] = useState('');
  const ref = useRef<HTMLDivElement>(null);
  // No timer for idle workspaces. A completed tool can publish a new ledger entry.
  const results = useMemo(() => literatureResults(messages), [messages]);
  const retry = () => {
    fail(false);
    reload((v) => v + 1);
  };
  useEffect(() => {
    if (!workspace) return;
    let stopped = false,
      timer: ReturnType<typeof setTimeout>;
    async function load() {
      const [ledger, list] = await Promise.all([
        api.fetchLiteratureLedger(workspace).catch(() => null),
        api.fetchLiteratureJobs().catch(() => null),
      ]);
      if (stopped) return;
      const jobs = list?.success
        ? list.jobs
            .map((s) => s.job)
            .filter(
              (j) =>
                j.sessionId &&
                normalize(j.workspaceDir) === normalize(workspace) &&
                j.status !== 'cancelled',
            )
        : undefined;
      set((prev) => {
        const old = prev?.workspace === workspace ? prev : undefined;
        return {
          workspace,
          entries: ledger?.success ? ledger.index.entries : (old?.entries ?? []),
          jobs: jobs ?? old?.jobs ?? [],
          error: !ledger?.success || !jobs,
        };
      });
      if (jobs?.some((j) => j.status === 'running' || j.status === 'waiting_user'))
        timer = setTimeout(load, 3000);
    }
    void load();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [workspace, session, enabled, refresh, version]);
  const current = state?.workspace === workspace ? state : undefined;
  const entries = current?.entries ?? [];
  const available = enabled || entries.length > 0;
  const jobs = current?.jobs ?? [];
  const own = jobs.filter((j) => j.sessionId === session);
  const needs = (j: Job) =>
    j.requiresConfirmation ||
    j.items.some((i) => i.status === 'login_needed' || i.status === 'disambiguation_needed');
  const pending = own.find(needs) ?? jobs.find(needs);
  const id = pending?.sessionId === session ? pending?.jobId : undefined;
  useEffect(() => {
    const el = ref.current;
    if (!id || !el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => hide(entry.isIntersecting ? '' : id));
    observer.observe(el);
    return () => observer.disconnect();
  }, [id]);
  const select = (view: View) => show({ workspace, session, view });
  const navigate = (view: View) => {
    props.expand();
    select(view);
  };
  const view =
    request?.workspace === workspace && request.session === session ? request.view : undefined;
  const run = async (action: () => Promise<api.LiteratureJobActionResponse>) => {
    if (submitting.current) return;
    submitting.current = true;
    lock(true);
    try {
      if (!(await action()).success) throw Error();
      retry();
    } catch {
      fail(true);
    } finally {
      submitting.current = false;
      lock(false);
    }
  };
  const copy = (text: string) => {
    void copyPlainText(text).catch(() => fail(true));
  };
  return {
    props,
    version,
    available,
    entries,
    own,
    pending,
    hidden,
    ref,
    view,
    navigate,
    select,
    results,
    retry,
    run,
    busy,
    copy,
    fail,
    error: failure || current?.error,
    loading: !current,
  };
}
const Context = createContext<ReturnType<typeof useHost> | null>(null);
export const useLiterature = () => useContext(Context);
export function LiteratureHost(props: Props) {
  const host = useHost(props);
  return <Context.Provider value={host}>{props.children}</Context.Provider>;
}
export function LiteraturePill() {
  const { t } = useTranslation('chat');
  const h = useLiterature();
  const j = h?.pending;
  if (!h || !j) return null;
  const count = j.items.filter((i) => i.status === 'login_needed').length;
  const local = j.sessionId === h.props.session;
  return (
    <LiteratureFloatingPill
      className="pointer-events-auto absolute bottom-20 right-6 z-[45]"
      needsUserAction
      isCardVisible={local && h.hidden !== j.jobId}
      label={count ? t('literatureHost.login', { count }) : t('literatureHost.confirm')}
      onJumpToCard={() => {
        if (!local) {
          h.props.jump(j.sessionId!);
          return;
        }
        h.ref.current?.scrollIntoView({
          behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
            ? 'instant'
            : 'smooth',
          block: 'center',
        });
        h.ref.current?.focus({ preventScroll: true });
      }}
    />
  );
}
function Retry() {
  const { t } = useTranslation('chat');
  const h = useLiterature();
  return h?.error ? (
    <button className="p-2 text-xs text-[var(--accent)]" onClick={h.retry}>
      {t('literatureHost.retry')}
    </button>
  ) : null;
}
function candidates(items: Job['items']) {
  return items.map((i) => ({
    id: i.itemId,
    title: i.title || i.rawQuery,
    authors: i.authors?.join(', ') ?? '',
    year: i.year,
    journal: i.journal,
    access: i.pmcid || i.arxivId ? ('open' as const) : ('school_login' as const),
    defaultChecked: !!(i.pmcid || i.arxivId),
  }));
}
export function LiteratureCards() {
  const h = useLiterature();
  if (!h || !h.props.session) return null;
  const singles = h.entries.filter(
    (e) =>
      h.results.fetched.has(e.bibKey) && !h.own.some((j) => j.items.some((i) => itemEntry([e], i))),
  );
  const review = h.results.latest;
  if (!h.own.length && !h.results.topics.size && !singles.length && !(review && h.available))
    return null;
  const { workspace, session } = h.props;
  return (
    <div className="mx-auto w-[calc(100%-1rem)] max-w-[720px] space-y-3 pt-4 pb-3">
      <Retry />
      {singles.map((e) => (
        <LiteratureSinglePaperRow
          key={paperId(e)}
          paper={{
            ...ledgerEntryToLibraryItem(e),
            authors: e.authors.join(', '),
          }}
          onOpenPaper={() => h.navigate({ paper: paperId(e) })}
        />
      ))}
      {[...h.results.topics].map(([key, items]) => {
        const records = items.map((c, k) => ({
          itemId: String(k),
          title: c.t,
          rawQuery: c.ids.doi || c.ids.pmid || c.ids.pmcid || c.ids.arxiv || c.t,
          authors: [...new Set([c.a?.f, c.a?.l].filter((a): a is string => !!a))],
          year: c.y,
          journal: c.j,
          doi: c.ids.doi,
          pmid: c.ids.pmid,
          pmcid: c.ids.pmcid,
          arxivId: c.ids.arxiv,
        }));
        const remaining = records.filter(
          (r) =>
            !h.own.some(
              (j) => j.kind === 'search' && j.items.some((i) => i.rawQuery === r.rawQuery),
            ),
        );
        if (!remaining.length) return null;
        return (
          <LiteratureTopicSelectCard
            key={key + JSON.stringify(remaining.map((r) => r.itemId))}
            submitting={h.busy}
            candidates={remaining.map((r) => ({
              id: r.itemId,
              title: r.title,
              authors: r.authors.join(', '),
              year: r.year,
              journal: r.journal,
              access: items[Number(r.itemId)].oa ? 'open' : 'school_login',
              defaultChecked: items[Number(r.itemId)].oa,
            }))}
            onDownloadSelected={(ids) =>
              void h.run(() =>
                api.createLiteratureJob({
                  kind: 'search',
                  origin: 'user_specified',
                  sessionId: session,
                  workspaceDir: workspace,
                  items: remaining
                    .filter((r) => ids.includes(r.itemId))
                    .map(({ itemId: _, ...item }) => item),
                }),
              )
            }
          />
        );
      })}
      {h.own.map((job) => (
        <div
          key={JSON.stringify([workspace, session, job.jobId])}
          tabIndex={-1}
          ref={h.pending === job ? h.ref : undefined}
        >
          <JobCard job={job} />
        </div>
      ))}
      {review && h.available && (
        <LiteratureCitedReviewView
          {...review}
          activeCitationId={h.view?.citation}
          onSelectCitation={(c) => h.navigate({ review: true, citation: c.id })}
        />
      )}
    </div>
  );
}
function JobCard({ job }: { job: Job }) {
  const h = useLiterature()!;
  const { jobId: id, items } = job;
  const { generation, ...claim } = useDownloadClaim(
    h.props.workspace,
    h.props.enabled &&
      !job.requiresConfirmation &&
      job.status !== 'completed' &&
      items.some((i) => i.status === 'login_needed'),
    h.fail,
  );
  const entries = items
    .filter((i) => i.status === 'completed')
    .flatMap((i) => itemEntry(h.entries, i) ?? []);
  const e = entries[0];
  if (job.requiresConfirmation)
    return (
      <LiteratureTopicSelectCard
        candidates={candidates(items)}
        submitting={h.busy}
        onDownloadSelected={(ids) => void h.run(() => api.confirmLiteratureJob(id, ids))}
      />
    );
  if (job.kind === 'single' && job.status === 'completed' && e)
    return (
      <LiteratureSinglePaperRow
        paper={{
          ...ledgerEntryToLibraryItem(e),
          authors: e.authors.join(', '),
        }}
        onOpenPaper={() => h.navigate({ paper: paperId(e) })}
      />
    );
  const login = items.find((i) => i.status === 'login_needed' && original(i));
  const school = (url: string) =>
    void import('@tauri-apps/api/core')
      .then(({ invoke }) =>
        invoke('cmd_literature_open_login_window', {
          url,
          targetDir: h.props.workspace.replaceAll('\\', '/').replace(/\/+$/, '') + '/papers',
        }),
      )
      .catch(() => h.fail(true));
  const launch = (url: string) => void openExternal(url).catch(() => h.fail(true));
  return (
    <LiteratureBatchProgressCard
      key={generation}
      {...claim}
      job={job}
      onOpenInUserBrowser={h.props.enabled && login ? () => launch(original(login)!) : undefined}
      onResolveDisambiguation={(item, c) =>
        void h.run(() => api.resolveLiteratureDisambiguation(id, item, c))
      }
      onRecheckLogin={() =>
        void h.run(() => api.resumeLiteratureJobLogin(id, { includeRateLimited: false }))
      }
      onSkipLoginItems={() => void h.run(() => api.skipLiteratureJobLogin(id))}
      onOpenSchoolLogin={login ? () => school(original(login)!) : undefined}
      onOpenLibrary={h.available ? () => h.navigate({}) : undefined}
      onWriteReview={h.available ? () => h.navigate({ review: true }) : undefined}
      onExportBibtex={
        entries.some((x) => x.bibtex)
          ? () =>
              h.copy(
                entries
                  .map((x) => x.bibtex)
                  .filter(Boolean)
                  .join('\n\n'),
              )
          : undefined
      }
      onExportRis={e ? () => h.copy(entries.map(ris).join('\r\n\r\n')) : undefined}
      onIssueAction={(item, action) => {
        const url = original(item);
        const entry = itemEntry(h.entries, item);
        if (action === 'view_file' && entry) h.navigate({ paper: paperId(entry) });
        else if (action === 'retry')
          void h.run(() =>
            api.createLiteratureJob({
              workspaceDir: h.props.workspace,
              sessionId: h.props.session,
              kind: 'single',
              origin: 'user_specified',
              items: [
                {
                  rawQuery: item.rawQuery,
                  doi: item.doi,
                  pmid: item.pmid,
                  pmcid: item.pmcid,
                  arxivId: item.arxivId,
                  title: item.title,
                },
              ],
            }),
          );
        else if (url && action === 'login_institution') school(url);
        else if (url && action !== 'view_file') launch(url);
        else h.fail(true);
      }}
    />
  );
}
export function LiteraturePane() {
  const { t } = useTranslation('chat');
  const h = useLiterature();
  if (!h) return null;
  const {
    view,
    entries,
    results: { latest },
    select,
  } = h;
  const entry = entries.find((e) => paperId(e) === view?.paper);
  const citation =
    latest && view?.citation && Object.hasOwn(latest.citations, view.citation)
      ? latest.citations[view.citation]
      : undefined;
  return (
    <div className="absolute inset-0 flex min-h-0 flex-col overflow-auto bg-[var(--paper)] text-sm">
      <Retry />
      {h.loading ? (
        <span className="p-3">{t('literatureHost.loading')}</span>
      ) : view?.review || entry ? (
        <button className="p-2 text-left" onClick={() => select({ active: view?.paper })}>
          {t('literatureHost.back')}
        </button>
      ) : (
        <button className="p-2 text-right" onClick={() => select({ review: true })}>
          {t('literatureHost.trace')}
        </button>
      )}
      {view?.review ? (
        latest ? (
          citation ? (
            <LiteratureCitationTracePane
              citation={citation}
              onBackToList={() => select({ review: true })}
              onOpenFullReader={
                entries.some((e) => paperId(e) === citation.paperId)
                  ? (paper) => select({ paper })
                  : undefined
              }
            />
          ) : (
            <LiteratureCitedReviewView
              {...latest}
              onSelectCitation={(c) => select({ review: true, citation: c.id })}
            />
          )
        ) : (
          <p className="p-3">{t('literatureHost.empty')}</p>
        )
      ) : entry ? (
        <Reader key={paperId(entry) + ':' + h.version} entry={entry} />
      ) : (
        !h.loading && (
          <LiteratureLibraryPanel
            items={entries.map(ledgerEntryToLibraryItem)}
            activeItemId={view?.active}
            onSelectItem={(item) => select({ paper: item.id })}
          />
        )
      )}
    </div>
  );
}
function Reader({ entry: e }: { entry: Entry }) {
  const { t } = useTranslation('chat');
  const h = useLiterature()!;
  const { workspace, open } = h.props;
  const { readPreview, downloadFileBytes } = useWorkspaceFileService(workspace);
  const md = paperPath(workspace, e.localMdPath, 'md');
  const pdf = paperPath(workspace, e.localPdfPath, 'pdf');
  const [body, setBody] = useState('');
  const [bytes, setBytes] = useState<ArrayBuffer>();
  const [pdfError, setPdfError] = useState(false);
  const reportPdfError = useCallback(() => setPdfError(true), []);
  const url = original(e);
  const { fail } = h;
  useEffect(() => {
    let disposed = false;
    if (md)
      void readPreview({ path: md })
        .then((r) => {
          if (!disposed) setBody(r.content);
        })
        .catch(() => {
          if (!disposed) fail(true);
        });
    if (pdf)
      void downloadFileBytes({ path: pdf })
        .then((data) => {
          if (!disposed) setBytes(data);
        })
        .catch(() => {
          if (!disposed) setPdfError(true);
        });
    return () => {
      disposed = true;
    };
  }, [md, pdf, readPreview, downloadFileBytes, fail]);
  const file = md || pdf;
  return (
    <LiteraturePaperReader
      paper={{
        id: paperId(e),
        title: e.title,
        authors: e.authors.join(', '),
        journal: e.journal,
        year: e.year,
        doi: e.doi,
        bodyText: body,
        issueReason: !file ? t('literatureHost.unavailable') : undefined,
        bodyOriginLabel: e.fulltextOrigin === 'pdf_converted' ? '由 PDF 转换' : undefined,
        pdfFileName: pdf?.split('/').pop(),
        pdfSlot: pdf ? (
          pdfError ? (
            <button onClick={h.retry}>{t('literatureHost.pdfError')}</button>
          ) : bytes ? (
            <div className="relative flex h-96 min-h-0 flex-col">
              <Suspense fallback={<span>{t('literatureHost.loading')}</span>}>
                <PdfViewer bytes={bytes} onError={reportPdfError} onEmpty={reportPdfError} />
              </Suspense>
            </div>
          ) : (
            <span>{t('literatureHost.loading')}</span>
          )
        ) : undefined,
      }}
      onCopyBibtex={e.bibtex ? () => h.copy(e.bibtex) : undefined}
      onCopyRis={() => h.copy(ris(e))}
      onAskPaper={file ? () => open([file]) : undefined}
      onOpenExternal={url ? () => void openExternal(url).catch(() => fail(true)) : undefined}
    />
  );
}
