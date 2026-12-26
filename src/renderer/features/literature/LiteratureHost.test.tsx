import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LiteratureHost, LiteratureCards, LiteraturePane, LiteraturePill } from './LiteratureHost';
import { DirectoryPanelTabs } from '@/components/directory-panel/DirectoryPanelTabs';
import * as api from '@/api/literatureV2';
import type { Message } from '@/types/chat';

const services = vi.hoisted(() => ({
  readPreview: vi.fn(async () => ({ content: 'Body from disk' })),
  downloadFileBytes: vi.fn(async () => new ArrayBuffer(42)),
  readFileAsBlobUrl: vi.fn(async () => ({ blobUrl: 'blob:unsupported', revoke: vi.fn() })),
  invoke: vi.fn(async () => ({})),
}));
vi.mock('@/hooks/useWorkspaceFileService', () => ({ useWorkspaceFileService: () => services }));
vi.mock('@/components/richdoc/PdfViewer', () => ({
  default: ({ bytes }: { bytes: ArrayBuffer }) => <div>PDF bytes {bytes.byteLength}</div>,
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: services.invoke }));
vi.mock('@/api/literatureV2', () => ({
  skipLiteratureJobLogin: vi.fn(async () => ({ success: true })),
  resumeLiteratureJobLogin: vi.fn(async () => ({ success: true })),
  resolveLiteratureDisambiguation: vi.fn(async () => ({ success: true })),
  confirmLiteratureJob: vi.fn(async () => ({ success: true })),
  fetchLiteratureLedger: vi.fn(async () => ({
    success: true,
    index: { entries: [] },
  })),
  fetchLiteratureJobs: vi.fn(async () => ({ success: true, jobs: [] })),
  createLiteratureJob: vi.fn(async () => ({ success: true })),
}));
const props = {
  workspace: 'C:/project',
  session: 's',
  enabled: true,
  refresh: 0,
  messages: [] as Message[],
  expand: vi.fn(),
  jump: vi.fn(),
  open: vi.fn(),
};
it('gates the library tab and opens empty library', async () => {
  const ui = (enabled: boolean) => (
    <LiteratureHost {...props} enabled={enabled}>
      <DirectoryPanelTabs value="workspace" onChange={vi.fn()} />
      <LiteraturePane />
    </LiteratureHost>
  );
  const view = render(ui(false));
  expect(screen.getAllByRole('tab')).toHaveLength(2);
  view.rerender(ui(true));
  expect(screen.getAllByRole('tab')).toHaveLength(3);
  expect(await screen.findByTestId('literature-library-panel')).toBeTruthy();
});
it('creates search job from compact skill output', async () => {
  const messages = [
    {
      content: [
        {
          type: 'tool_use',
          tool: {
            id: 't',
            parsedInput: { command: 'node literature.mjs search topic --json' },
            result: JSON.stringify({
              query: 'topic',
              items: [{ t: 'Paper', ids: { doi: '10.1/test' }, oa: true }],
            }),
          },
        },
      ],
    },
  ] as unknown as Message[];
  render(
    <LiteratureHost {...props} messages={messages}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-topic-download-btn'));
  await waitFor(() =>
    expect(api.createLiteratureJob).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's',
        items: [expect.objectContaining({ doi: '10.1/test' })],
      }),
    ),
  );
});
it('only floats for an offscreen pending card', async () => {
  let observe!: (visible: boolean) => void;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(cb: (v: unknown[]) => void) {
        observe = (v) => cb([{ isIntersecting: v }]);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(api.fetchLiteratureJobs).mockResolvedValueOnce({
    success: true,
    jobs: [
      {
        job: {
          jobId: 'j',
          workspaceDir: props.workspace,
          sessionId: 's',
          status: 'waiting_user',
          items: [{ itemId: '1', status: 'login_needed', rawQuery: 'A' }],
        },
      },
    ],
  } as unknown as api.LiteratureJobsListResponse);
  render(
    <LiteratureHost {...props}>
      <LiteraturePill />
      <LiteratureCards />
    </LiteratureHost>,
  );
  await waitFor(() => expect(observe).toBeDefined());
  observe(false);
  expect(await screen.findByTestId('literature-floating-pill')).toBeTruthy();
  observe(true);
  await waitFor(() => expect(screen.queryByTestId('literature-floating-pill')).toBeNull());
  vi.unstubAllGlobals();
});

it('opens only a successful fetch matched to the active workspace ledger', async () => {
  const entry = {
    bibKey: 'paper',
    title: 'Study',
    authors: ['Author'],
    localPdfPath: '',
    localMdPath: '',
    doi: '10.1/test',
  };
  vi.mocked(api.fetchLiteratureLedger).mockResolvedValueOnce({
    success: true,
    index: { entries: [entry] },
  } as unknown as api.LiteratureLedgerResponse);
  const messages = [
    {
      content: [
        {
          type: 'tool_use',
          tool: {
            id: 'f',
            parsedInput: {
              command: 'node literature.mjs fetch 10.1/test --json',
            },
            result: JSON.stringify({ status: 'cached', bibKey: 'paper' }),
          },
        },
      ],
    },
  ] as unknown as Message[];
  render(
    <LiteratureHost {...props} enabled={false} messages={messages}>
      <LiteratureCards />
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-single-paper-row'));
  expect(await screen.findByTestId('literature-paper-reader')).toBeTruthy();
});
it('opens a structured citation in the trace pane', async () => {
  const citation = {
    id: 'x',
    paperId: 'p',
    label: '1',
    paperTitle: 'Study',
    authorsAndJournal: 'Author',
    location: 'p1',
    highlightQuote: 'Original passage',
  };
  const messages = [
    {
      role: 'assistant',
      content: JSON.stringify({
        title: 'Review',
        sections: [
          {
            heading: 'Findings',
            segments: [{ type: 'citation', citationId: 'x' }],
          },
        ],
        citations: { x: citation },
      }),
    },
  ] as Message[];
  render(
    <LiteratureHost {...props} messages={messages}>
      <LiteratureCards />
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-cite-ref-x'));
  expect((await screen.findByTestId('literature-trace-highlight')).textContent).toContain(
    'Original passage',
  );
});

function jobs(...overrides: Record<string, unknown>[]) {
  vi.mocked(api.fetchLiteratureJobs).mockResolvedValue({
    success: true,
    jobs: overrides.map((o) => ({
      job: {
        jobId: 'j',
        workspaceDir: props.workspace,
        sessionId: 's',
        kind: 'batch',
        status: 'waiting_user',
        items: [
          {
            itemId: '1',
            status: 'login_needed',
            rawQuery: 'A',
            landingUrl: 'https://publisher.example/p',
          },
        ],
        ...o,
      },
    })),
  } as unknown as api.LiteratureJobsListResponse);
}
it('loads PDF-only papers through the canvas viewer without framing blob URLs', async () => {
  const entry = {
    bibKey: 'p',
    title: 'Study',
    authors: [],
    localPdfPath: 'C:/project/papers/p.pdf',
  };
  vi.mocked(api.fetchLiteratureLedger).mockResolvedValueOnce({
    success: true,
    index: { entries: [entry] },
  } as unknown as api.LiteratureLedgerResponse);
  const { container } = render(
    <LiteratureHost {...props}>
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-library-row-p'));
  expect(await screen.findByText('PDF bytes 42')).toBeTruthy();
  expect(services.downloadFileBytes).toHaveBeenCalledWith({ path: 'papers/p.pdf' });
  expect(container.querySelector('iframe')).toBeNull();
});
it('skips and rechecks via distinct routes and opens the native login window', async () => {
  jobs({});
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('登录学校'));
  await waitFor(() =>
    expect(services.invoke).toHaveBeenCalledWith('cmd_literature_open_login_window', {
      url: 'https://publisher.example/p',
      targetDir: 'C:/project/papers',
    }),
  );
  for (const label of ['跳过这 1 篇', '重新检查']) {
    fireEvent.click(screen.getByRole('button', { name: '更多选项' }));
    fireEvent.click(screen.getByText(label));
    if (label === '重新检查')
      await waitFor(() =>
        expect(api.resumeLiteratureJobLogin).toHaveBeenCalledWith('j', {
          includeRateLimited: false,
        }),
      );
    else await waitFor(() => expect(api.skipLiteratureJobLogin).toHaveBeenCalledWith('j'));
  }
});
it('routes disambiguation and excludes other workspaces', async () => {
  const amb = {
    items: [
      {
        itemId: 'a',
        rawQuery: 'A',
        status: 'disambiguation_needed',
        candidates: [{ id: 'c', title: 'Candidate', authors: [] }],
      },
    ],
  };
  jobs(amb, { ...amb, jobId: 'x', workspaceDir: 'D:/private' });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('点选确认'));
  fireEvent.click(screen.getByText('都不是'));
  await waitFor(() =>
    expect(api.resolveLiteratureDisambiguation).toHaveBeenCalledWith('j', 'a', 'none'),
  );
});
it('shows only a jump for a waiting job from another session', async () => {
  jobs({ sessionId: 'another' });
  render(
    <LiteratureHost {...props}>
      <LiteraturePill />
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-floating-pill'));
  expect(props.jump).toHaveBeenCalledWith('another');
  expect(screen.queryByTestId('literature-batch-card')).toBeNull();
});
it('confirms existing selections without defaulting to school login', async () => {
  jobs({
    requiresConfirmation: true,
    items: [
      { itemId: 'open', pmcid: 'PMC1', status: 'queued', rawQuery: 'Open' },
      { itemId: 'school', status: 'queued', rawQuery: 'Other' },
    ],
  });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByTestId('literature-topic-download-btn'));
  await waitFor(() => expect(api.confirmLiteratureJob).toHaveBeenCalledWith('j', ['open']));
});

it('retries a failed item with its source identifiers in the same session', async () => {
  jobs({
    status: 'completed',
    items: [
      {
        itemId: 'a',
        rawQuery: 'Query',
        doi: '10.1/failed',
        status: 'failed',
        failureCode: 'network_offline',
      },
    ],
  });
  render(
    <LiteratureHost {...props}>
      <LiteratureCards />
    </LiteratureHost>,
  );
  fireEvent.click(await screen.findByText('重试'));
  await waitFor(() =>
    expect(api.createLiteratureJob).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's',
        workspaceDir: props.workspace,
        kind: 'single',
        items: [expect.objectContaining({ doi: '10.1/failed' })],
      }),
    ),
  );
});
it('recovers after a failed list request and ignores a different workspace', async () => {
  vi.mocked(api.fetchLiteratureLedger).mockRejectedValueOnce(new Error('offline'));
  render(
    <LiteratureHost {...props}>
      <LiteraturePane />
    </LiteratureHost>,
  );
  fireEvent.click(
    await screen.findByText(/加载或操作失败|literatureHost.retry|Literature request failed/),
  );
  await waitFor(() =>
    expect(
      screen.queryByText(/加载或操作失败|literatureHost.retry|Literature request failed/),
    ).toBeNull(),
  );
});
it('only starts collecting after explicit consent and stops on return', async () => {
  jobs({});
  services.invoke.mockImplementation(async (...args: unknown[]) =>
    args[0] === 'cmd_literature_claim_poll_once' ? [{fileName: 'Trial.pdf'}] : {});
  const open = vi.spyOn(window, 'open').mockReturnValue(null);
  Object.defineProperty(navigator, 'locks', { configurable: true, value: {
    request: (_name: string, _options: unknown, run: (lock: object) => Promise<void>) => run({}),
  } });
  render(<LiteratureHost {...props}><LiteratureCards /></LiteratureHost>);
  fireEvent.click(await screen.findByText('用我的浏览器打开'));
  expect(await screen.findByText('允许')).toBeVisible();
  expect(services.invoke).not.toHaveBeenCalledWith('cmd_literature_claim_start_wait', expect.anything());
  fireEvent.click(screen.getByText('我自己拖进来'));
  expect(screen.queryByText(/已自动认领/)).toBeNull();
  expect(services.invoke).not.toHaveBeenCalledWith('cmd_literature_claim_start_wait', expect.anything());
  fireEvent.click(screen.getByText('返回登录选项'));
  fireEvent.click(screen.getByText('用我的浏览器打开'));
  fireEvent.click(await screen.findByText('允许'));
  await waitFor(() => expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_start_wait', { targetDir: 'C:/project/papers' }));
  expect(await screen.findByText(/Trial.pdf/, {}, {timeout: 4000})).toHaveTextContent('已复制');
  expect(screen.getByTestId('literature-downloads-watching')).toHaveTextContent('已自动认领 1 / 1 篇');
  fireEvent.click(screen.getByText('返回登录选项'));
  await waitFor(() => expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_stop_wait'));
  expect(open).toHaveBeenCalledWith('https://publisher.example/p', '_blank', 'noopener,noreferrer');
  expect(services.invoke).toHaveBeenCalledWith('cmd_literature_claim_set_consent', {consented: false});
  services.invoke.mockResolvedValue({});
  open.mockRestore();
  Reflect.deleteProperty(navigator, 'locks');
});
