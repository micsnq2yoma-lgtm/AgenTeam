import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiGetJson: vi.fn(),
  apiPostJson: vi.fn(),
}));

vi.mock('@/api/apiFetch', () => ({
  apiGetJson: (...args: unknown[]) => mocks.apiGetJson(...args),
  apiPostJson: (...args: unknown[]) => mocks.apiPostJson(...args),
}));

import {
  skipLiteratureJobLogin,
  cancelLiteratureJob,
  confirmLiteratureJob,
  createLiteratureJob,
  fetchLiteratureJobs,
  fetchLiteratureLedger,
  resolveLiteratureDisambiguation,
  resumeLiteratureJobLogin,
} from './literatureV2';

describe('literatureV2 Sidecar API client contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apiGetJson.mockResolvedValue({ success: true });
    mocks.apiPostJson.mockResolvedValue({ success: true });
  });

  it('skips only pending logins using the dedicated action', async () => {
    await skipLiteratureJobLogin('job/a');
    expect(mocks.apiPostJson).toHaveBeenCalledWith('/api/plugins/literature/jobs/job%2Fa/skip-login', {});
  });

  it('calls POST /api/plugins/literature/jobs/:id/resume with aligned resume options', async () => {
    await resumeLiteratureJobLogin('job/24');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job%2F24/resume',
      { includeLoginNeeded: true },
    );

    await resumeLiteratureJobLogin('job-24', {
      publisher: 'elsevier',
      includeLoginNeeded: true,
      includeRateLimited: false,
    });
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-24/resume',
      {
        publisher: 'elsevier',
        includeLoginNeeded: true,
        includeRateLimited: false,
      },
    );
  });

  it('maps "none" and empty candidateId to null on /disambiguate so the server skips cleanly instead of 404', async () => {
    await resolveLiteratureDisambiguation('job-1', 'item-a1', 'none');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-1/disambiguate',
      { itemId: 'item-a1', candidateId: null },
    );

    await resolveLiteratureDisambiguation('job-1', 'item-a2', '   ');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-1/disambiguate',
      { itemId: 'item-a2', candidateId: null },
    );

    await resolveLiteratureDisambiguation('job-1', 'item-a3', 'cand-opt-1');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-1/disambiguate',
      { itemId: 'item-a3', candidateId: 'cand-opt-1' },
    );
  });

  it('always sends a selectedItemIds array on /confirm so omitted arguments never trigger HTTP 400', async () => {
    await confirmLiteratureJob('job-1');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-1/confirm',
      { selectedItemIds: [] },
    );

    await confirmLiteratureJob('job-1', ['c1', 'c3']);
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-1/confirm',
      { selectedItemIds: ['c1', 'c3'] },
    );
  });

  it('routes ledger, list, create, and cancel endpoints accurately', async () => {
    await fetchLiteratureLedger('C:/ws/papers');
    expect(mocks.apiGetJson).toHaveBeenCalledWith(
      '/api/plugins/literature/ledger?workspace=C%3A%2Fws%2Fpapers',
    );

    await fetchLiteratureJobs();
    expect(mocks.apiGetJson).toHaveBeenCalledWith('/api/plugins/literature/jobs');

    await createLiteratureJob({
      kind: 'single',
      origin: 'user_specified',
      workspaceDir: 'C:/ws',
      items: [{ rawQuery: '10.1056/NEJMoa1911303' }],
    });
    expect(mocks.apiPostJson).toHaveBeenCalledWith('/api/plugins/literature/jobs', {
      kind: 'single',
      origin: 'user_specified',
      workspaceDir: 'C:/ws',
      items: [{ rawQuery: '10.1056/NEJMoa1911303' }],
    });

    await cancelLiteratureJob('job-99');
    expect(mocks.apiPostJson).toHaveBeenLastCalledWith(
      '/api/plugins/literature/jobs/job-99/cancel',
      {},
    );
  });
});
