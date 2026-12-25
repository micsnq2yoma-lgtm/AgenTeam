import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PeerReviewCardPayload, PeerReviewRun } from '../../../shared/types/peer-review';

import { attempt, cardPayload, reviewRun, seat } from './peerReviewTestData';

const mocks = vi.hoisted(() => ({
  apiPost: vi.fn(),
  globalFetch: vi.fn(),
  openFileTarget: vi.fn(),
}));

vi.mock('@/api/tauriClient', async (load) => ({
  ...(await load<typeof import('@/api/tauriClient')>()),
  globalSidecarFetch: mocks.globalFetch,
  ensureSessionSidecar: vi.fn(async () => undefined),
  releaseSessionSidecar: vi.fn(async () => undefined),
}));
vi.mock('@/context/TabContext', async (load) => {
  const api = { tabId: 't', agentDir: '/work', apiGet: vi.fn(), apiPost: mocks.apiPost };
  const core = { sessionId: 'session-1', isColdReadOnlyPreview: false };
  return {
    ...(await load<typeof import('@/context/TabContext')>()),
    useTabApiOptional: () => api,
    useTabCoreStateOptional: () => core,
  };
});
vi.mock('@/context/FileActionContext', () => ({
  useFileAction: () => ({ openFileTarget: mocks.openFileTarget }),
}));
vi.mock('@/utils/appDataDir', () => ({ getAgenteamDataDir: async () => '/data' }));
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));

import { PeerReviewDecisionCard } from './PeerReviewDecisionCard';
import { peerReviewRunStore } from './peerReviewRunStore';

let counter = 0;
/** Every test owns a fresh run id because the store is app-wide. */
function show(
  runPatch: Partial<PeerReviewRun> = {},
  payloadPatch: Partial<PeerReviewCardPayload> = {},
) {
  const runId = `run-${(counter += 1)}`;
  const payload = cardPayload({ runId, ...payloadPatch });
  const run = reviewRun({ runId, cardPayload: payload, ...runPatch });
  let served = run;
  mocks.globalFetch.mockImplementation(
    async () => new Response(JSON.stringify({ ok: true, run: served })),
  );
  peerReviewRunStore.publish(run);
  render(<PeerReviewDecisionCard payload={payload} />);
  return {
    run,
    serve: (next: PeerReviewRun) => {
      served = next;
    },
  };
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const pick = (name: string) => fireEvent.click(screen.getByRole('radio', { name }));

function decided(consumed: boolean): Partial<PeerReviewRun> {
  return {
    phase: 'decided',
    decisionState: {
      status: 'decided',
      consumed,
      selections: { D1: '1A（文件存储）' },
      customNote: '先小范围',
      submissionId: 'old',
    },
  };
}

describe('PeerReviewDecisionCard', () => {
  beforeEach(() => vi.clearAllMocks());

  it('compares the disputed stances and submits the picked option with its name', async () => {
    const { run } = show();
    expect(screen.getByText('存储方案')).toBeInTheDocument();
    expect(screen.getByText('迁移成本低')).toBeInTheDocument();
    expect(screen.getByText('查询更快')).toBeInTheDocument();
    expect(screen.getAllByText('综合推荐')).toHaveLength(1);
    expect(button('确认拍板')).toBeDisabled();

    mocks.apiPost.mockResolvedValue({ ok: true, run: { ...run, ...decided(true), revision: 8 } });
    pick('1B 数据库');
    fireEvent.change(screen.getByPlaceholderText('补充一句（可选）'), {
      target: { value: '注意迁移' },
    });
    fireEvent.click(button('确认拍板'));

    await screen.findByText('已拍板决策凭证');
    expect(mocks.apiPost).toHaveBeenCalledTimes(1);
    expect(mocks.apiPost).toHaveBeenCalledWith(`/api/peer-review/runs/${run.runId}/decide`, {
      expectedRevision: 7,
      submissionId: expect.any(String),
      action: 'confirm',
      selections: { D1: '1B（数据库）' },
      customNote: '注意迁移',
    });
  });

  it('claims a unanimous vote only for a full panel', () => {
    show(
      {},
      {
        consensusTier: 'unanimous',
        dimensions: [],
        structuredData: { consensusPoints: ['保留单一权威'], disagreements: [] },
      },
    );
    expect(screen.getByText('全票共识 1 项')).toBeInTheDocument();
    expect(button('确认拍板')).toBeEnabled();
  });

  it('labels a reduced panel, its absent seat and a blind suspect, never as unanimous', () => {
    show(
      {
        seats: [
          seat('gpt', 'GPT 顾问', { r1: attempt({ blindSuspect: true }) }),
          seat('gemini', 'Gemini 顾问'),
        ],
      },
      { consensusTier: 'reduced_panel', participatingSeats: ['gpt'], absentSeats: ['gemini'] },
    );
    expect(screen.getByText('独立初审（未提供他席内容 · 已工具审计）')).toBeInTheDocument();
    expect(screen.getByText('缺席：Gemini 顾问')).toBeInTheDocument();
    expect(screen.getByText('GPT 顾问 疑似接触他席内容，独立性存疑')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('全票');
  });

  it('never recommends an option when the vote is tied', () => {
    const base = cardPayload();
    show({}, { dimensions: [{ ...base.dimensions[0], tied: true, recommendedChoice: 'A' }] });
    expect(screen.getByText('平票')).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('推荐');
  });

  it('keeps the full report and the drafts when structured output is unavailable', async () => {
    const { run } = show({}, { markdownFallback: true, structuredData: null, dimensions: [] });
    expect(await screen.findByText('综合结论正文')).toBeInTheDocument();
    fireEvent.click(button(/GPT 顾问 · 第 1 轮/));
    await waitFor(() =>
      expect(mocks.openFileTarget).toHaveBeenCalledWith({
        scope: 'local',
        path: '/data/peer-reviews/artifacts/fixture/r1-gpt-a1.md',
      }),
    );
    expect(document.body.textContent).not.toContain(run.runId);
    expect(button('确认拍板')).toBeEnabled();
  });

  it('can be withdrawn before the host consumes the decision', async () => {
    const { run } = show(decided(false));
    expect(screen.queryByRole('button', { name: '追加变更拍板' })).toBeNull();
    expect(screen.getByText('先小范围')).toBeInTheDocument();
    mocks.apiPost.mockResolvedValue({
      ok: true,
      run: { ...reviewRun(), runId: run.runId, cardPayload: run.cardPayload, revision: 8 },
    });
    fireEvent.click(button('撤回重选'));
    expect(await screen.findByRole('button', { name: '确认拍板' })).toBeInTheDocument();
    expect(mocks.apiPost.mock.calls[0][1]).toMatchObject({
      action: 'revoke_before_consumption',
      selections: {},
    });
  });

  it('is locked after consumption and only accepts an amendment', async () => {
    const { run } = show(decided(true));
    expect(screen.queryByRole('button', { name: '撤回重选' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    fireEvent.click(button('追加变更拍板'));
    expect(screen.getByRole('radio', { name: '1A 文件存储' })).toBeChecked();
    pick('1B 数据库');
    mocks.apiPost.mockResolvedValue({ ok: true, run: { ...run, revision: 8 } });
    fireEvent.click(button('追加变更拍板'));
    await screen.findByText('已拍板决策凭证');
    expect(mocks.apiPost.mock.calls[0][1]).toMatchObject({
      action: 'amend_after_consumption',
      selections: { D1: '1B（数据库）' },
      expectedRevision: 7,
    });
  });

  it('reloads the run after a revision conflict and asks for a new choice', async () => {
    const { run, serve } = show();
    serve({ ...run, revision: 9, updatedAtMs: 9 });
    mocks.apiPost.mockRejectedValueOnce(Object.assign(new Error('stale'), { status: 409 }));
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    expect(await screen.findByText('评审状态已更新，请重新选择')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: '1A 文件存储' })).not.toBeChecked();

    mocks.apiPost.mockResolvedValue({ ok: true, run: { ...run, ...decided(true), revision: 10 } });
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    await screen.findByText('已拍板决策凭证');
    expect(mocks.apiPost.mock.calls[1][1]).toMatchObject({ expectedRevision: 9 });
  });

  it('shows error before message and reuses the submission id for an unchanged retry', async () => {
    const { run } = show();
    mocks.apiPost.mockRejectedValueOnce({ error: '主会话不可用', message: 'generic' });
    pick('1A 文件存储');
    fireEvent.click(button('确认拍板'));
    expect(await screen.findByRole('alert')).toHaveTextContent('主会话不可用');
    mocks.apiPost.mockResolvedValue({ ok: true, run: { ...run, ...decided(true), revision: 8 } });
    await act(async () => {
      fireEvent.click(button('确认拍板'));
    });
    const [first, second] = mocks.apiPost.mock.calls.map((call) => call[1].submissionId);
    expect(second).toBe(first);
  });

  it('offers no action once the run was cancelled', () => {
    show({ phase: 'cancelled' });
    expect(screen.getByText('存储方案')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认拍板' })).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
  });
});
