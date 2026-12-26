import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { LiteratureHost, LiteratureCards, LiteraturePane, LiteraturePill } from './LiteratureHost';
import { DirectoryPanelTabs } from '@/components/directory-panel/DirectoryPanelTabs';
import * as api from '@/api/literatureV2';
import type { Message } from '@/types/chat';

vi.mock('@/api/literatureV2', () => ({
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
