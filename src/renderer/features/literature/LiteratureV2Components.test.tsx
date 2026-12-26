import { i18n } from '@/i18n';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  LiteratureBatchProgressCard,
  LiteratureCitationTracePane,
  LiteratureCitedReviewView,
  LiteratureFloatingPill,
  LiteratureLibraryPanel,
  LiteraturePaperReader,
  LiteratureSinglePaperRow,
  LiteratureTopicSelectCard,
  findForbiddenLiteratureTerms,
  ledgerEntryToLibraryItem,
  type LiteratureLibraryItem,
  type LiteratureReviewCitation,
} from './index';
import type { LiteratureJobRecord } from '../../../shared/literatureV2';

function expectZeroForbiddenTerms(container: HTMLElement): void {
  const hits = findForbiddenLiteratureTerms(container.textContent ?? '');
  expect(hits).toEqual([]);
}

describe('Literature v2.0 UI components (Slices 2, 3, 4)', () => {
  it('Slice 2A: renders single-paper inline entry without extra confirmation clutter', () => {
    const onOpenPaper = vi.fn();
    const { container } = render(
      <LiteratureSinglePaperRow
        paper={{
          id: 'p2',
          title: 'Dapagliflozin in Patients with Heart Failure and Reduced Ejection Fraction',
          authors: 'McMurray JJV, Solomon SD 等',
          year: 2019,
          journal: 'N Engl J Med',
        }}
        onOpenPaper={onOpenPaper}
      />,
    );

    const row = screen.getByTestId('literature-single-paper-row');
    expect(row).toHaveTextContent('Dapagliflozin in Patients with Heart Failure');
    expect(row).toHaveTextContent('McMurray JJV, Solomon SD 等 · 2019 · N Engl J Med · 已存入 papers/');
    expect(row).toHaveTextContent('阅读全文');

    fireEvent.click(row);
    expect(onOpenPaper).toHaveBeenCalledTimes(1);
    expectZeroForbiddenTerms(container);
  });

  it('Slice 2B: updates primary CTA "下载 N 篇" dynamically with candidate selection', () => {
    const onDownloadSelected = vi.fn();
    const { container } = render(
      <LiteratureTopicSelectCard
        candidates={[
          {
            id: 'c1',
            title: 'Paper One',
            authors: 'Solomon SD',
            year: 2023,
            journal: 'N Engl J Med',
            access: 'open',
            defaultChecked: true,
          },
          {
            id: 'c2',
            title: 'Paper Two',
            authors: 'Voors AA',
            year: 2024,
            journal: 'Circulation',
            access: 'school_login',
            defaultChecked: true,
          },
          {
            id: 'c3',
            title: 'Paper Three',
            authors: 'James S',
            year: 2024,
            journal: 'NEJM Evidence',
            access: 'open',
            defaultChecked: false,
          },
        ]}
        onDownloadSelected={onDownloadSelected}
      />,
    );

    const downloadBtn = screen.getByTestId('literature-topic-download-btn');
    expect(downloadBtn).toHaveTextContent('下载 2 篇');
    expect(screen.getAllByText('开放全文')).toHaveLength(2);
    expect(screen.getByText('需学校登录')).toBeInTheDocument();

    const checkboxes = screen.getAllByRole('checkbox');
    fireEvent.click(checkboxes[2]);
    expect(downloadBtn).toHaveTextContent('下载 3 篇');

    fireEvent.click(downloadBtn);
    expect(onDownloadSelected).toHaveBeenCalledWith(['c1', 'c2', 'c3']);

    // Uncheck all -> button disables cleanly
    fireEvent.click(checkboxes[0]);
    fireEvent.click(checkboxes[1]);
    fireEvent.click(checkboxes[2]);
    expect(downloadBtn).toHaveTextContent('下载 0 篇');
    expect(downloadBtn).toBeDisabled();
    expectZeroForbiddenTerms(container);
  });

  it('Slices 2C/3A/3B: runs direct items in parallel with disambiguation and merged school login + browser auto-claim consent', () => {
    const onResolveDisambiguation = vi.fn();
    const onOpenSchoolLogin = vi.fn();
    const onOpenInUserBrowser = vi.fn();
    const onConfirmDownloadsClaim = vi.fn();
    const onSkipLoginItems = vi.fn();

    const runningJob: LiteratureJobRecord = {
      jobId: 'job-24',
      kind: 'batch',
      origin: 'user_specified',
      workspaceDir: '/ws',
      papersDir: '/ws/papers',
      status: 'running',
      requiresConfirmation: false,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      items: [
        { itemId: 'd1', rawQuery: 'doi:1', title: 'Direct Done', status: 'completed', updatedAt: '' },
        { itemId: 'd2', rawQuery: 'doi:2', title: 'Direct Running', status: 'downloading', updatedAt: '' },
        {
          itemId: 'a1',
          rawQuery: '清单第 11 行：张伟 等 (2024)',
          status: 'disambiguation_needed',
          candidates: [
            {
              id: 'opt-1',
              title: '达格列净改善射血分数保留型心衰多中心研究',
              authors: ['张伟', '李建国'],
              year: 2024,
              journal: '中华心血管病杂志',
            },
            {
              id: 'opt-2',
              title: 'SGLT2 抑制剂临床应用进展',
              authors: ['张伟'],
              year: 2024,
              journal: '临床心血管病杂志',
            },
          ],
          updatedAt: '',
        },
        { itemId: 'l1', rawQuery: 'school-1', title: 'School Paper 1', status: 'login_needed', updatedAt: '' },
        { itemId: 'l2', rawQuery: 'school-2', title: 'School Paper 2', status: 'login_needed', updatedAt: '' },
      ],
    };

    const { container, rerender } = render(
      <LiteratureBatchProgressCard
        job={runningJob}
        hasDownloadsClaimConsent={false}
        claimedCount={1}
        lastClaimedFileName="McMurray_2024.pdf"
        onResolveDisambiguation={onResolveDisambiguation}
        onOpenSchoolLogin={onOpenSchoolLogin}
        onOpenInUserBrowser={onOpenInUserBrowser}
        onConfirmDownloadsClaim={onConfirmDownloadsClaim}
        onSkipLoginItems={onSkipLoginItems}
      />,
    );

    expect(screen.getByText('正在下载')).toBeInTheDocument();
    expect(screen.getByText('2 篇需要学校登录')).toBeInTheDocument();

    // Expand disambiguation -> pick candidate or "都不是" (never match percentages)
    fireEvent.click(screen.getByRole('button', { name: '点选确认' }));
    expect(screen.getByText('达格列净改善射血分数保留型心衰多中心研究')).toBeInTheDocument();
    expect(screen.getByText('都不是')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\d+%/);

    fireEvent.click(screen.getByText('都不是'));
    expect(onResolveDisambiguation).toHaveBeenCalledWith('a1', 'none');

    expect(screen.getByRole('progressbar', { name: '下载进度' })).toHaveAttribute('aria-valuenow', '20');
    expect(screen.queryByText('用我的浏览器打开')).toBeNull();
    fireEvent.click(screen.getByText('展开篇目'));
    expect(screen.getByText(/School Paper 1/)).toBeVisible();
    rerender(<LiteratureBatchProgressCard
      job={{ ...runningJob, status: 'waiting_user' }}
      claimedCount={1}
      lastClaimedFileName="McMurray_2024.pdf"
      onOpenSchoolLogin={onOpenSchoolLogin}
      onOpenInUserBrowser={onOpenInUserBrowser}
      onConfirmDownloadsClaim={onConfirmDownloadsClaim}
      onSkipLoginItems={onSkipLoginItems}
    />);
    // Overflow menu contains Skip & Recheck, never "我已完成，继续"
    fireEvent.click(screen.getByRole('button', { name: '更多选项' }));
    expect(screen.getByRole('menuitem', { name: '跳过这 2 篇' })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: '重新检查' })).toBeInTheDocument();
    expect(screen.queryByText(/我已完成/)).not.toBeInTheDocument();

    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: '更多选项' })).toHaveFocus();
    // School login action
    fireEvent.click(screen.getByRole('button', { name: '登录学校' }));
    expect(onOpenSchoolLogin).toHaveBeenCalledTimes(1);

    // "用我的浏览器打开" -> triggers first-time Downloads folder auto-claim consent
    fireEvent.click(screen.getByRole('button', { name: '用我的浏览器打开' }));
    expect(onOpenInUserBrowser).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('literature-downloads-consent')).toHaveTextContent(
      '自动认领下载文件夹里的新论文？',
    );
    fireEvent.click(screen.getByRole('button', { name: '允许' }));
    expect(onConfirmDownloadsClaim).toHaveBeenCalledWith(true);
    expect(screen.getByTestId('literature-downloads-watching')).toHaveTextContent(
      '正在等待下载（已自动认领 1 / 2 篇）',
    );
    expectZeroForbiddenTerms(container);
  });

  it('Slice 3D: renders completed state with "N 篇已入库", primary "基于这些论文写综述", and itemized failure reasons', () => {
    const onExportBibtex = vi.fn();
    const onExportRis = vi.fn();
    const onWriteReview = vi.fn();
    const onOpenLibrary = vi.fn();
    const onIssueAction = vi.fn();

    const completedJob: LiteratureJobRecord = {
      jobId: 'job-done',
      kind: 'batch',
      origin: 'user_specified',
      workspaceDir: '/ws',
      papersDir: '/ws/papers',
      status: 'completed',
      requiresConfirmation: false,
      createdAt: '2026-12-25T00:00:00.000Z',
      updatedAt: '2026-12-25T00:00:00.000Z',
      items: [
        { itemId: 'ok1', rawQuery: 'doi:ok1', title: 'Paper Ok 1', status: 'completed', updatedAt: '' },
        { itemId: 'ok2', rawQuery: 'doi:ok2', title: 'Paper Ok 2', status: 'completed', updatedAt: '' },
        {
          itemId: 'err1',
          rawQuery: 'doi:err1',
          title: 'Wrong File Paper',
          status: 'failed',
          failureCode: 'content_mismatch',
          updatedAt: '',
        },
        {
          itemId: 'err2',
          rawQuery: 'doi:err2',
          title: 'Unsubscribed Paper',
          status: 'failed',
          failureCode: 'institution_not_subscribed',
          updatedAt: '',
        },
      ],
    };

    const { container } = render(
      <LiteratureBatchProgressCard
        job={completedJob}
        onExportBibtex={onExportBibtex}
        onExportRis={onExportRis}
        onWriteReview={onWriteReview}
        onOpenLibrary={onOpenLibrary}
        onIssueAction={onIssueAction}
      />,
    );

    for (const [label, callback] of [['导出 BibTeX (.bib)', onExportBibtex], ['导出 RIS (.ris)', onExportRis]] as const) {
      fireEvent.click(screen.getByRole('button', {name: '更多操作'}));
      expect(screen.getByRole('menuitem', { name: '加入知识库' })).toBeDisabled();
      fireEvent.click(screen.getByRole('menuitem', {name: label}));
      expect(callback).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('menu')).toBeNull();
    }
    expect(screen.getByText('写综述')).toBeVisible();
    expect(screen.getByText('2 篇已入库')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '基于这些论文写综述' }));
    expect(onWriteReview).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '打开文献库' }));
    expect(onOpenLibrary).toHaveBeenCalledTimes(1);

    expect(screen.getByText('2 篇需要处理')).toBeInTheDocument();
    expect(screen.getByText('下到的不是这一篇')).toBeInTheDocument();
    expect(screen.getByText('学校没有订阅这篇')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '查看文件' }));
    expect(onIssueAction).toHaveBeenCalledWith(completedJob.items[2], 'view_file');
    expectZeroForbiddenTerms(container);
  });

  it('Slice 3C: shows conditional floating pill ONLY when card is out of view and waiting for user', () => {
    const onJumpToCard = vi.fn();

    // Card visible -> hidden
    const { rerender, container } = render(
      <LiteratureFloatingPill
        isCardVisible={true}
        needsUserAction={true}
        label="6 篇论文等你登录"
        onJumpToCard={onJumpToCard}
      />,
    );
    expect(screen.queryByTestId('literature-floating-pill')).not.toBeInTheDocument();

    // Card hidden, not waiting on user -> hidden
    rerender(
      <LiteratureFloatingPill
        isCardVisible={false}
        needsUserAction={false}
        label="正在下载"
        onJumpToCard={onJumpToCard}
      />,
    );
    expect(screen.queryByTestId('literature-floating-pill')).not.toBeInTheDocument();

    // Card hidden + needs user -> visible with --accent-warm
    rerender(
      <LiteratureFloatingPill
        isCardVisible={false}
        needsUserAction={true}
        label="6 篇论文等你登录"
        onJumpToCard={onJumpToCard}
      />,
    );
    const pill = screen.getByTestId('literature-floating-pill');
    expect(pill).toHaveTextContent('6 篇论文等你登录');
    expect(pill.className).toContain('border-[var(--accent-warm)]');
    expect(screen.getByTestId('literature-floating-pill-dot').className).toContain(
      'bg-[var(--accent-warm)]',
    );
    fireEvent.click(pill);
    expect(onJumpToCard).toHaveBeenCalledTimes(1);

    // Running tone uses --status-running
    rerender(
      <LiteratureFloatingPill
        isCardVisible={false}
        needsUserAction={true}
        tone="running"
        label="正在下载 14 篇"
        onJumpToCard={onJumpToCard}
      />,
    );
    expect(screen.getByTestId('literature-floating-pill-dot').className).toContain(
      'bg-[var(--status-running)]',
    );
    expectZeroForbiddenTerms(container);
  });

  it('Slice 4A: filters library by search & "全部｜需要处理", badges ONLY abnormal items, and hides reader switcher when single format', () => {
    const onSelectItem = vi.fn();
    const items: LiteratureLibraryItem[] = [
      ledgerEntryToLibraryItem({
        bibKey: 'solomon2023',
        title: 'Dapagliflozin in Heart Failure',
        year: 2023,
        journal: 'N Engl J Med',
        authors: ['Solomon SD', 'McMurray JJV'],
        doi: '10.1056/NEJMoa2206286',
        pmid: '',
        pmcid: 'PMC123',
        arxivId: '',
        sha256: 'abc',
        localPdfPath: '/ws/papers/solomon.pdf',
        localMdPath: '/ws/papers/solomon.md',
        localSourcePath: '',
        sourceTier: 'pmc',
        sourceName: 'PMC',
        landingUrl: '',
        bibtex: '',
        updatedAt: '',
        verificationStatus: 'verified',
        fulltextOrigin: 'pmc_jats',
      }),
      {
        id: 'scan-1',
        title: 'Scanned Clinical Trial',
        authors: 'Kosiborod MN',
        year: 2024,
        journal: 'JACC',
        needsReview: true,
      },
      {
        id: 'abs-1',
        title: 'Conference Abstract Only',
        authors: 'Patel R',
        year: 2023,
        journal: 'Circulation',
        abstractOnly: true,
      },
      {
        id: 'hidden-q',
        title: 'Hidden Internal Quarantine File',
        authors: 'Internal',
        localPdfPath: '/ws/papers/_quarantine/bad.pdf',
      },
    ];

    const { container } = render(
      <LiteratureLibraryPanel items={items} activeItemId="solomon2023" onSelectItem={onSelectItem} />,
    );

    // Internal quarantine path excluded
    expect(screen.queryByText('Hidden Internal Quarantine File')).not.toBeInTheDocument();

    // Normal item has zero exception badge; abnormal items show "请核对" / "仅摘要"
    expect(screen.queryByTestId('literature-library-tag-solomon2023')).not.toBeInTheDocument();
    expect(screen.getByTestId('literature-library-tag-scan-1')).toHaveTextContent('请核对');
    expect(screen.getByTestId('literature-library-tag-abs-1')).toHaveTextContent('仅摘要');

    // Filter to "需要处理"
    fireEvent.click(screen.getByRole('button', { name: '需要处理 2' }));
    expect(screen.queryByText('Dapagliflozin in Heart Failure')).not.toBeInTheDocument();
    expect(screen.getByText('Scanned Clinical Trial')).toBeInTheDocument();
    expect(screen.getByText('Conference Abstract Only')).toBeInTheDocument();

    // Search
    fireEvent.change(screen.getByLabelText('搜索文献库'), { target: { value: 'Patel' } });
    expect(screen.queryByText('Scanned Clinical Trial')).not.toBeInTheDocument();
    expect(screen.getByText('Conference Abstract Only')).toBeInTheDocument();
    expectZeroForbiddenTerms(container);

    // Paper reader: both body + PDF -> shows switcher
    const onAskPaper = vi.fn();
    const { rerender, container: readerContainer } = render(
      <LiteraturePaperReader
        paper={{
          id: 'p1',
          title: 'Dapagliflozin in Heart Failure',
          authors: 'Solomon SD',
          year: 2023,
          journal: 'N Engl J Med',
          bodyText: 'Full structured body text.',
          bodyOriginLabel: '由 PDF 转换',
          pdfFileName: 'Solomon_2023.pdf',
        }}
        onAskPaper={onAskPaper}
      />,
    );
    expect(screen.getByTestId('literature-reader-mode-switch')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'PDF' }));
    expect(screen.getByTestId('literature-reader-pdf-view')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('literature-ask-paper-btn'));
    expect(onAskPaper).toHaveBeenCalledTimes(1);
    expectZeroForbiddenTerms(readerContainer);

    // Paper reader: PDF only -> hides switcher
    rerender(
      <LiteraturePaperReader
        paper={{
          id: 'p4',
          title: 'Empagliflozin in HFpEF',
          authors: 'Anker SD',
          year: 2021,
          journal: 'N Engl J Med',
          pdfFileName: 'Anker_2021.pdf',
        }}
      />,
    );
    expect(screen.queryByTestId('literature-reader-mode-switch')).not.toBeInTheDocument();
    expect(screen.getByTestId('literature-reader-pdf-view')).toBeInTheDocument();
    expectZeroForbiddenTerms(readerContainer);
  });

  it('Slice 4B: jumps from inline review citation to highlighted passage and displays unfound claim marker', () => {
    const citation: LiteratureReviewCitation = {
      id: 'c-solomon',
      paperId: 'p1',
      label: '[1] Solomon 2023 · p.1281',
      paperTitle: 'Dapagliflozin in Heart Failure',
      authorsAndJournal: 'Solomon SD 等 · 2023 · N Engl J Med',
      location: 'p.1281 · Table 2',
      highlightQuote: 'Dapagliflozin reduced the combined risk (HR 0.82; P<0.001).',
    };
    const onSelectCitation = vi.fn();

    const { container } = render(
      <div>
        <LiteratureCitedReviewView
          title="SGLT2 抑制剂临床获益综述"
          sections={[
            {
              heading: '1. 心血管终点',
              segments: [
                { type: 'text', text: 'DELIVER 试验证实主要终点显著下降' },
                { type: 'citation', citationId: 'c-solomon' },
                { type: 'text', text: '；五年远期生存率' },
                { type: 'unfound' },
                { type: 'text', text: '。' },
              ],
            },
          ]}
          citations={{ 'c-solomon': citation }}
          activeCitationId="c-solomon"
          onSelectCitation={onSelectCitation}
        />
        <LiteratureCitationTracePane citation={citation} />
      </div>,
    );

    fireEvent.click(screen.getByTestId('literature-cite-ref-c-solomon'));
    expect(onSelectCitation).toHaveBeenCalledWith(citation);
    expect(screen.getByTestId('literature-unfound-claim')).toHaveTextContent(
      '未在已下载论文中找到',
    );
    expect(screen.getByTestId('literature-trace-highlight')).toHaveTextContent(
      'Dapagliflozin reduced the combined risk',
    );
    expectZeroForbiddenTerms(container);
  });
});

it('localizes inline papers and locks selections during submission', async () => {
  await i18n.changeLanguage('en-US');
  const paper = { id: 'p', title: 'Trial', authors: 'A' };
  render(<><LiteratureSinglePaperRow paper={paper} />
    <LiteratureTopicSelectCard candidates={[{ ...paper, access: 'open', defaultChecked: true }]} submitting onDownloadSelected={vi.fn()} /></>);
  expect(screen.getByText('Read full text')).toBeVisible();
  expect(screen.getByText(/Saved to papers/)).toBeVisible();
  expect(screen.getByRole('checkbox')).toBeDisabled();
  expect(screen.getByRole('button', {name: 'Download 1 paper'})).toBeDisabled();
});
