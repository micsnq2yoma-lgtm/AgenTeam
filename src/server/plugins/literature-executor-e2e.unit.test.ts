import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import type { LiteratureJobCounts, LiteratureJobRecord } from '../../shared/literatureV2';
import { writeLiteratureConfig } from './literature-config';
import { LiteratureLedgerService, resolveLedgerIndexPath, resolveLibraryBibPath, resolvePapersDir } from './literature-ledger';
import { getGlobalLiteratureJobQueue, LiteratureJobQueueService } from './literature-queue';
import { GlobalLiteratureRateLimiter } from './literature-rate-limiter';
import { handleLiteratureRoutes, type LiteratureRouteDeps } from './literature-routes';

function makeSyntheticPdf(options: {
  text?: string;
  titleMeta?: string;
  pageCount?: number;
  sizeBytes?: number;
} = {}): Buffer {
  const pages = Math.max(1, options.pageCount ?? 3);
  const pageObjects = Array.from({ length: pages }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join('\n');
  const titlePart = options.titleMeta ? `/Title (${options.titleMeta})` : '';
  const textPart = options.text ? `(${options.text}) Tj` : '';
  const header = `%PDF-1.7\n${titlePart}\n${pageObjects}\nBT ${textPart} ET\n`;
  const footer = '\n%%EOF\n';
  const targetSize = Math.max(options.sizeBytes ?? 10_000, header.length + footer.length + 16);
  const padLen = targetSize - header.length - footer.length;
  return Buffer.from(header + ' '.repeat(padLen) + footer, 'latin1');
}

async function callRoute(
  method: string,
  pathAndQuery: string,
  deps: LiteratureRouteDeps,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const url = new URL(`http://127.0.0.1:43123${pathAndQuery}`);
  const req = new Request(url.toString(), {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const resp = await handleLiteratureRoutes(req, url, deps);
  if (!resp) throw new Error(`Route not handled: ${method} ${pathAndQuery}`);
  const parsed = (await resp.json()) as Record<string, unknown>;
  return { status: resp.status, json: parsed };
}

async function waitForJobSettled(
  jobId: string,
  deps: LiteratureRouteDeps,
  timeoutMs = 5_000,
): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await callRoute('GET', `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}`, deps);
    const job = res.json.job as LiteratureJobRecord;
    const counts = res.json.counts as LiteratureJobCounts;
    if (counts.queued === 0 && counts.downloading === 0) {
      return { job, counts };
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  const last = await callRoute('GET', `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}`, deps);
  return {
    job: last.json.job as LiteratureJobRecord,
    counts: last.json.counts as LiteratureJobCounts,
  };
}

describe('ISS-042 PR-C-backend: Production LiteratureItemExecutor & skip-login E2E', () => {
  it('executes mixed batch via default production executor (OA PDF, PMC JATS MD, mismatch quarantine, 403 login_needed) and persists ledger + broadcasts', async () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-e2e-user-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-e2e-ws-'));
    try {
      const validOaPdf = makeSyntheticPdf({
        titleMeta: 'Open Access Deep Learning Study',
        text: 'DOI 10.1000/oa.valid.1 Open Access Deep Learning Study full text body',
      });
      const mismatchedPdf = makeSyntheticPdf({
        titleMeta: 'Completely Different Unrelated Paper',
        text: 'DOI 10.9999/wrong.paper.999 Completely Different Unrelated Paper content',
      });
      const jatsXml = `<?xml version="1.0" encoding="UTF-8"?>
<article>
  <front>
    <article-meta>
      <title-group><article-title>Clinical Trial of JATS Fulltext</article-title></title-group>
      <abstract><p>Structured abstract from Europe PMC JATS XML.</p></abstract>
    </article-meta>
  </front>
  <body>
    <sec><title>Introduction</title><p>Full body paragraph one.</p></sec>
    <sec><title>Results</title>
      <table>
        <thead><tr><th>Group</th><th>Outcome</th></tr></thead>
        <tbody><tr><td>Control</td><td>12%</td></tr><tr><td>Treatment</td><td>48%</td></tr></tbody>
      </table>
    </sec>
  </body>
</article>`;

      const fetchImpl: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        // 1. OpenAlex single-DOI metadata lookup (free, no key)
        if (url.includes('api.openalex.org/works/') && decodeURIComponent(url).includes('10.1000/oa.valid.1')) {
          return new Response(JSON.stringify({
            title: 'Open Access Deep Learning Study',
            publication_year: 2025,
            doi: 'https://doi.org/10.1000/oa.valid.1',
            authorships: [{ author: { display_name: 'Alice Zhang' } }],
            primary_location: {
              landing_page_url: 'https://example.org/oa-valid-1',
              source: { display_name: 'Journal of Open AI', host_organization_name: 'Open Press' },
            },
            best_oa_location: { pdf_url: 'https://example.org/pdfs/oa-valid-1.pdf' },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://example.org/pdfs/oa-valid-1.pdf') {
          return new Response(new Uint8Array(validOaPdf), {
            status: 200,
            headers: { 'Content-Type': 'application/pdf' },
          });
        }

        // 2. Europe PMC JATS XML fulltext
        if (url.includes('www.ebi.ac.uk/europepmc/webservices/rest/PMC1234567/fullTextXML')) {
          return new Response(jatsXml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
        }
        if (url.includes('europepmc.org/backend/ptpmcrender.fcgi') && url.includes('PMC1234567')) {
          return new Response('Not available', { status: 404, headers: { 'Content-Type': 'text/plain' } });
        }

        // 3. Mismatched PDF (wrong DOI inside PDF)
        if (url.includes('api.openalex.org/works/') && decodeURIComponent(url).includes('10.1000/mismatch.paper.2')) {
          return new Response(JSON.stringify({
            title: 'Expected Quantum Paper',
            publication_year: 2024,
            doi: 'https://doi.org/10.1000/mismatch.paper.2',
            authorships: [{ author: { display_name: 'Bob Li' } }],
            best_oa_location: { pdf_url: 'https://example.org/pdfs/wrong.pdf' },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://example.org/pdfs/wrong.pdf') {
          return new Response(new Uint8Array(mismatchedPdf), {
            status: 200,
            headers: { 'Content-Type': 'application/pdf' },
          });
        }

        // 4. Paywalled publisher returning 403
        if (url.includes('api.openalex.org/works/') && decodeURIComponent(url).includes('10.1016/j.paywall.2025.001')) {
          return new Response(JSON.stringify({
            title: 'Paywalled Clinical Review',
            publication_year: 2025,
            doi: 'https://doi.org/10.1016/j.paywall.2025.001',
            authorships: [{ author: { display_name: 'Carol Wu' } }],
            primary_location: {
              landing_page_url: 'https://www.sciencedirect.com/science/article/pii/S0001',
              source: { display_name: 'The Lancet', host_organization_name: 'Elsevier' },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://www.sciencedirect.com/science/article/pii/S0001') {
          return new Response('<html>Sign in via your institution</html>', {
            status: 403,
            headers: { 'Content-Type': 'text/html' },
          });
        }

        return new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
      });

      const broadcastEvents: Array<{ event: string; data: unknown }> = [];
      const ledger = new LiteratureLedgerService();
      const rateLimiter = new GlobalLiteratureRateLimiter();
      // Deliberately omit deps.jobQueue to verify handleLiteratureRoutes injects the real production executor!
      const deps: LiteratureRouteDeps = {
        userDir,
        ledger,
        rateLimiter,
        fetchImpl,
        broadcast: (event, data) => {
          broadcastEvents.push({ event, data });
        },
      };

      const created = await callRoute('POST', '/api/plugins/literature/jobs', deps, {
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'oa-1', rawQuery: '10.1000/oa.valid.1', doi: '10.1000/oa.valid.1' },
          { itemId: 'jats-2', rawQuery: 'PMC1234567', pmcid: 'PMC1234567', title: 'Clinical Trial of JATS Fulltext', authors: ['Dr. Chen'], year: 2025 },
          { itemId: 'bad-3', rawQuery: '10.1000/mismatch.paper.2', doi: '10.1000/mismatch.paper.2' },
          { itemId: 'paywall-4', rawQuery: '10.1016/j.paywall.2025.001', doi: '10.1016/j.paywall.2025.001' },
        ],
      });
      expect(created.status).toBe(201);
      const jobId = (created.json.job as LiteratureJobRecord).jobId;

      const settled = await waitForJobSettled(jobId, deps);
      expect(settled.job.status).toBe('waiting_user');
      expect(settled.counts.completed).toBe(2);
      expect(settled.counts.failed).toBe(1);
      expect(settled.counts.loginNeeded).toBe(1);

      const oaItem = settled.job.items.find((i) => i.itemId === 'oa-1')!;
      expect(oaItem.status).toBe('completed');
      expect(oaItem.verificationStatus).toBe('verified');
      expect(oaItem.localPdfPath && existsSync(oaItem.localPdfPath)).toBe(true);
      expect(oaItem.bibKey).toBeTruthy();

      const jatsItem = settled.job.items.find((i) => i.itemId === 'jats-2')!;
      expect(jatsItem.status).toBe('completed');
      expect(jatsItem.localMdPath && existsSync(jatsItem.localMdPath)).toBe(true);
      const mdContent = readFileSync(jatsItem.localMdPath!, 'utf8');
      expect(mdContent).toContain('Clinical Trial of JATS Fulltext');
      expect(mdContent).toContain('Structured abstract from Europe PMC JATS XML.');
      expect(mdContent).toContain('| Control | 12% |');

      const badItem = settled.job.items.find((i) => i.itemId === 'bad-3')!;
      expect(badItem.status).toBe('failed');
      expect(badItem.failureCode).toBe('content_mismatch');
      expect(badItem.verificationStatus).toBe('mismatch');
      expect(badItem.quarantinePath).toContain('_quarantine');
      expect(badItem.quarantinePath && existsSync(badItem.quarantinePath)).toBe(true);

      const paywallItem = settled.job.items.find((i) => i.itemId === 'paywall-4')!;
      expect(paywallItem.status).toBe('login_needed');
      expect(paywallItem.failureCode).toBe('institution_login_needed');

      // Verify ledger persisted on disk and via GET /ledger (and mismatch is NOT in ledger)
      const papersDir = resolvePapersDir(workspaceDir);
      expect(existsSync(resolveLedgerIndexPath(papersDir))).toBe(true);
      expect(existsSync(resolveLibraryBibPath(papersDir))).toBe(true);

      const ledgerResp = await callRoute(
        'GET',
        `/api/plugins/literature/ledger?workspace=${encodeURIComponent(workspaceDir)}`,
        deps,
      );
      expect(ledgerResp.status).toBe(200);
      const entries = ((ledgerResp.json.index as { entries: Array<{ doi: string; pmcid: string }> }).entries);
      expect(entries).toHaveLength(2);
      expect(entries.some((e) => e.doi === '10.1000/oa.valid.1')).toBe(true);
      expect(entries.some((e) => e.pmcid === 'PMC1234567')).toBe(true);
      expect(entries.some((e) => e.doi === '10.1000/mismatch.paper.2')).toBe(false);

      // Verify broadcast pushed real-time updates
      expect(broadcastEvents.some((e) => e.event === 'literature:job-updated')).toBe(true);
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('supports skip-login via both /skip-login and /resume { skipLoginNeeded: true } without re-queuing rate_limited items, and completes job when only login_needed remained', async () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-skip-user-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-skip-ws-'));
    try {
      const rateLimiter = new GlobalLiteratureRateLimiter();
      const ledger = new LiteratureLedgerService();
      // Pause elsevier so the elsevier item lands in rate_limited
      rateLimiter.recordRateLimitHit('elsevier', { retryAfterSeconds: 1800 });

      const queue = new LiteratureJobQueueService({
        userDir,
        ledger,
        rateLimiter,
        executor: async (_job, item) => {
          if (item.itemId === 'login-item') {
            return { status: 'login_needed', failureCode: 'institution_login_needed', publisher: 'wiley' };
          }
          return { status: 'completed', bibKey: 'ok2025' };
        },
      });
      const deps: LiteratureRouteDeps = { userDir, ledger, rateLimiter, jobQueue: queue };

      // Job 1: mix of login_needed + rate_limited -> skip-login via /resume { skipLoginNeeded: true }
      const created1 = await callRoute('POST', '/api/plugins/literature/jobs', deps, {
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'login-item', rawQuery: '10.1002/login', doi: '10.1002/login', publisher: 'wiley' },
          { itemId: 'rate-item', rawQuery: '10.1016/rate', doi: '10.1016/rate', publisher: 'elsevier' },
        ],
      });
      const job1Id = (created1.json.job as LiteratureJobRecord).jobId;
      await waitForJobSettled(job1Id, deps);

      // Even if cooldown expired in the meantime, skipLoginNeeded MUST NOT touch rate_limited items!
      const afterResumeSkip = await callRoute(
        'POST',
        `/api/plugins/literature/jobs/${encodeURIComponent(job1Id)}/resume`,
        deps,
        { skipLoginNeeded: true },
      );
      expect(afterResumeSkip.status).toBe(200);
      const job1 = afterResumeSkip.json.job as LiteratureJobRecord;
      expect(job1.items.find((i) => i.itemId === 'login-item')?.status).toBe('skipped');
      expect(job1.items.find((i) => i.itemId === 'rate-item')?.status).toBe('rate_limited');
      expect(job1.status).toBe('waiting_user');

      // Job 2: only login_needed remains -> POST /skip-login transitions job to completed
      const created2 = await callRoute('POST', '/api/plugins/literature/jobs', deps, {
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'ok-item', rawQuery: '10.1000/ok', doi: '10.1000/ok' },
          { itemId: 'login-item', rawQuery: '10.1002/login2', doi: '10.1002/login2', publisher: 'wiley' },
        ],
      });
      const job2Id = (created2.json.job as LiteratureJobRecord).jobId;
      await waitForJobSettled(job2Id, deps);

      const afterSkipRoute = await callRoute(
        'POST',
        `/api/plugins/literature/jobs/${encodeURIComponent(job2Id)}/skip-login`,
        deps,
        {},
      );
      expect(afterSkipRoute.status).toBe(200);
      const job2 = afterSkipRoute.json.job as LiteratureJobRecord;
      expect(job2.items.find((i) => i.itemId === 'ok-item')?.status).toBe('completed');
      expect(job2.items.find((i) => i.itemId === 'login-item')?.status).toBe('skipped');
      expect(job2.status).toBe('completed');
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('classifies network errors as network_offline and uses official TDM proxy without leaking secrets', async () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-tdm-user-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-tdm-ws-'));
    const secretKey = 'els-secret-tdm-key-99887766';
    try {
      writeLiteratureConfig(
        {
          tdm: { elsevierApiKey: secretKey },
        },
        userDir,
      );

      const tdmPdf = makeSyntheticPdf({
        titleMeta: 'Elsevier TDM Authorized Paper',
        text: 'DOI 10.1016/j.tdm.2025.100 Elsevier TDM Authorized Paper body text',
      });

      let sawElsevierHeader = false;
      const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

        // Offline item throws network error
        if (decodeURIComponent(url).includes('10.1000/offline.999')) {
          const err = Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1 ${secretKey}`), { code: 'ECONNREFUSED' });
          throw err;
        }

        // Elsevier TDM item: OpenAlex has no OA PDF, Elsevier official TDM API returns PDF when X-ELS-APIKey is present
        if (url.includes('api.openalex.org/works/') && decodeURIComponent(url).includes('10.1016/j.tdm.2025.100')) {
          return new Response(JSON.stringify({
            title: 'Elsevier TDM Authorized Paper',
            publication_year: 2025,
            doi: 'https://doi.org/10.1016/j.tdm.2025.100',
            authorships: [{ author: { display_name: 'David Lin' } }],
            primary_location: {
              landing_page_url: 'https://www.sciencedirect.com/science/article/pii/S9999',
              source: { display_name: 'Cell Reports', host_organization_name: 'Elsevier' },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://api.elsevier.com/content/article/doi/')) {
          const headers = new Headers(init?.headers);
          if (headers.get('X-ELS-APIKey') === secretKey) {
            sawElsevierHeader = true;
            return new Response(new Uint8Array(tdmPdf), {
              status: 200,
              headers: { 'Content-Type': 'application/pdf' },
            });
          }
          return new Response('Unauthorized', { status: 401 });
        }

        return new Response('Not Found', { status: 404 });
      });

      const broadcastPayloads: string[] = [];
      const deps: LiteratureRouteDeps = {
        userDir,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl,
        broadcast: (_event, data) => {
          broadcastPayloads.push(JSON.stringify(data));
        },
      };

      const created = await callRoute('POST', '/api/plugins/literature/jobs', deps, {
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'offline-1', rawQuery: '10.1000/offline.999', doi: '10.1000/offline.999' },
          { itemId: 'tdm-2', rawQuery: '10.1016/j.tdm.2025.100', doi: '10.1016/j.tdm.2025.100' },
        ],
      });
      const jobId = (created.json.job as LiteratureJobRecord).jobId;
      const settled = await waitForJobSettled(jobId, deps);

      const offlineItem = settled.job.items.find((i) => i.itemId === 'offline-1')!;
      expect(offlineItem.status).toBe('failed');
      expect(offlineItem.failureCode).toBe('network_offline');
      expect(offlineItem.failureMessage ?? '').not.toContain(secretKey);

      const tdmItem = settled.job.items.find((i) => i.itemId === 'tdm-2')!;
      expect(sawElsevierHeader).toBe(true);
      expect(tdmItem.status).toBe('completed');
      expect(tdmItem.localPdfPath && existsSync(tdmItem.localPdfPath)).toBe(true);

      // Zero plaintext secret leakage across all broadcasts and job snapshots
      expect(JSON.stringify(settled)).not.toContain(secretKey);
      expect(broadcastPayloads.join('\n')).not.toContain(secretKey);
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('P1-1: distinguishes zero-config plain 403 paywall (no_legal_free_fulltext) vs configured/login-wall 403 (login_needed) vs logged-in 403 (institution_not_subscribed)', async () => {
    const userDirZero = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-zero-'));
    const userDirInst = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-inst-'));
    const userDirLoggedIn = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-logged-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p11-ws-'));
    try {
      // Case A: zero-config user + residual browser-profile should still classify plain 403 as no_legal_free_fulltext (NOT login_needed / NOT institution_not_subscribed)
      mkdirSync(join(userDirZero, 'plugins', 'literature', 'browser-profile'), { recursive: true });
      writeFileSync(join(userDirZero, 'plugins', 'literature', 'browser-profile', 'cookies.db'), 'stale');

      // Case B: configured institution, not logged in
      writeLiteratureConfig({ institution: { schoolName: 'Test University' } }, userDirInst);

      // Case C: configured institution + active browser session
      writeLiteratureConfig({ institution: { schoolName: 'Test University' } }, userDirLoggedIn);
      mkdirSync(join(userDirLoggedIn, 'plugins', 'literature', 'browser-profile'), { recursive: true });
      writeFileSync(join(userDirLoggedIn, 'plugins', 'literature', 'browser-profile', 'cookies.db'), 'active');

      const makeFetch = (): typeof fetch => vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('api.openalex.org/works/')) {
          return new Response(JSON.stringify({
            title: 'Subscription Only Article',
            publication_year: 2025,
            doi: 'https://doi.org/10.1000/sub.only.403',
            primary_location: { landing_page_url: 'https://publisher.example.org/article/403' },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://publisher.example.org/article/403') {
          return new Response('<html>Access denied: purchase article</html>', {
            status: 403,
            headers: { 'Content-Type': 'text/html' },
          });
        }
        return new Response('Not Found', { status: 404 });
      });

      // A. Zero-config + plain 403 -> failed (no_legal_free_fulltext), job completed (NOT waiting_user!)
      const depsZero: LiteratureRouteDeps = {
        userDir: userDirZero,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl: makeFetch(),
      };
      const cA = await callRoute('POST', '/api/plugins/literature/jobs', depsZero, {
        kind: 'single',
        origin: 'user_specified',
        workspaceDir,
        items: [{ itemId: 'plain-403', rawQuery: '10.1000/sub.only.403', doi: '10.1000/sub.only.403' }],
      });
      const sA = await waitForJobSettled((cA.json.job as LiteratureJobRecord).jobId, depsZero);
      expect(sA.job.status).toBe('completed');
      expect(sA.job.items[0].status).toBe('failed');
      expect(sA.job.items[0].failureCode).toBe('no_legal_free_fulltext');

      // B. Configured institution + not logged in + 403 -> login_needed
      const depsInst: LiteratureRouteDeps = {
        userDir: userDirInst,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl: makeFetch(),
      };
      const cB = await callRoute('POST', '/api/plugins/literature/jobs', depsInst, {
        kind: 'single',
        origin: 'user_specified',
        workspaceDir,
        items: [{ itemId: 'inst-403', rawQuery: '10.1000/sub.only.403', doi: '10.1000/sub.only.403' }],
      });
      const sB = await waitForJobSettled((cB.json.job as LiteratureJobRecord).jobId, depsInst);
      expect(sB.job.status).toBe('waiting_user');
      expect(sB.job.items[0].status).toBe('login_needed');
      expect(sB.job.items[0].failureCode).toBe('institution_login_needed');

      // C. Configured institution + logged in + 403 -> failed (institution_not_subscribed)
      const depsLogged: LiteratureRouteDeps = {
        userDir: userDirLoggedIn,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl: makeFetch(),
      };
      const cC = await callRoute('POST', '/api/plugins/literature/jobs', depsLogged, {
        kind: 'single',
        origin: 'user_specified',
        workspaceDir,
        items: [{ itemId: 'logged-403', rawQuery: '10.1000/sub.only.403', doi: '10.1000/sub.only.403' }],
      });
      const sC = await waitForJobSettled((cC.json.job as LiteratureJobRecord).jobId, depsLogged);
      expect(sC.job.status).toBe('completed');
      expect(sC.job.items[0].status).toBe('failed');
      expect(sC.job.items[0].failureCode).toBe('institution_not_subscribed');
    } finally {
      rmSync(userDirZero, { recursive: true, force: true });
      rmSync(userDirInst, { recursive: true, force: true });
      rmSync(userDirLoggedIn, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('P1-2: blocks direct SSRF targets (loopback, localhost, metadata IP, non-standard ports) and 302 redirects to loopback with zero forbidden fetch calls', async () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-ssrf-user-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-ssrf-ws-'));
    try {
      const requestedUrls: string[] = [];
      const fetchImpl: typeof fetch = vi.fn(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        requestedUrls.push(url);

        if (url.includes('api.openalex.org/works/') && decodeURIComponent(url).includes('10.1000/redirect.ssrf')) {
          return new Response(JSON.stringify({
            title: 'Redirect SSRF Test',
            publication_year: 2025,
            doi: 'https://doi.org/10.1000/redirect.ssrf',
            best_oa_location: { pdf_url: 'https://oa.example.org/redirect-to-loopback.pdf' },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url === 'https://oa.example.org/redirect-to-loopback.pdf') {
          return new Response(null, {
            status: 302,
            headers: { Location: 'http://127.0.0.1:9999/secret' },
          });
        }
        return new Response('Not Found', { status: 404 });
      });

      const deps: LiteratureRouteDeps = {
        userDir,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl,
      };

      const created = await callRoute('POST', '/api/plugins/literature/jobs', deps, {
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'ssrf-loopback', rawQuery: '10.1000/ssrf.1', doi: '10.1000/ssrf.1', landingUrl: 'http://127.0.0.1:18080/admin' },
          { itemId: 'ssrf-localhost', rawQuery: '10.1000/ssrf.2', doi: '10.1000/ssrf.2', landingUrl: 'http://localhost/secret' },
          { itemId: 'ssrf-meta', rawQuery: '10.1000/ssrf.3', doi: '10.1000/ssrf.3', landingUrl: 'http://169.254.169.254/latest/meta-data' },
          { itemId: 'ssrf-port', rawQuery: '10.1000/ssrf.4', doi: '10.1000/ssrf.4', landingUrl: 'https://example.org:8443/a.pdf' },
          { itemId: 'ssrf-redirect', rawQuery: '10.1000/redirect.ssrf', doi: '10.1000/redirect.ssrf' },
        ],
      });
      await waitForJobSettled((created.json.job as LiteratureJobRecord).jobId, deps);

      const forbiddenHits = requestedUrls.filter(
        (u) =>
          u.includes('127.0.0.1') ||
          u.includes('localhost') ||
          u.includes('169.254.169.254') ||
          u.includes(':8443'),
      );
      expect(forbiddenHits).toEqual([]);
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('P2-2 & P2-4 & P2-7: publisher-filtered skip-login does not skip items without publisher, catch path scrubs secrets, and journal alias maps to TDM publisher', async () => {
    const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p2-user-'));
    const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-p2-ws-'));
    const secretKey = 'els-p2-secret-key-55443322';
    try {
      writeLiteratureConfig({ tdm: { elsevierApiKey: secretKey } }, userDir);
      const ledger = new LiteratureLedgerService();
      const rateLimiter = new GlobalLiteratureRateLimiter();

      // P2-2 + P2-4 via direct queue
      const queue = new LiteratureJobQueueService({
        userDir,
        ledger,
        rateLimiter,
        executor: async (_job, item) => {
          if (item.itemId === 'boom') {
            throw new Error(`unexpected failure with ${secretKey}`);
          }
          return { status: 'login_needed', failureCode: 'institution_login_needed', publisher: item.publisher };
        },
      });
      const created = await queue.createJob({
        kind: 'batch',
        origin: 'user_specified',
        workspaceDir,
        items: [
          { itemId: 'wiley-login', rawQuery: '10.1002/a', doi: '10.1002/a', publisher: 'wiley' },
          { itemId: 'unknown-login', rawQuery: '10.1000/b', doi: '10.1000/b' },
          { itemId: 'boom', rawQuery: '10.1000/c', doi: '10.1000/c' },
        ],
      });
      await queue.waitForIdle(created.job.jobId);

      // P2-4: secret scrubbed in uncaught executor error
      const beforeSkip = queue.getJob(created.job.jobId)!;
      expect(beforeSkip.job.items.find((i) => i.itemId === 'boom')?.failureMessage).not.toContain(secretKey);

      // P2-2: skipping publisher='wiley' skips wiley-login ONLY, not unknown-login
      const afterSkip = await queue.skipLoginNeededItems(created.job.jobId, { publisher: 'wiley' });
      expect(afterSkip?.job.items.find((i) => i.itemId === 'wiley-login')?.status).toBe('skipped');
      expect(afterSkip?.job.items.find((i) => i.itemId === 'unknown-login')?.status).toBe('login_needed');

      // P2-3 (PubMed title search) + P2-7 (The Lancet -> elsevier TDM)
      const lancetPdf = makeSyntheticPdf({
        titleMeta: 'Lancet Randomized Study',
        text: 'DOI 10.1016/j.lancet.2025.777 Lancet Randomized Study full article',
      });
      const pmFetch: typeof fetch = vi.fn(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi')) {
          return new Response(JSON.stringify({ esearchresult: { idlist: ['40123456'] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi')) {
          return new Response(JSON.stringify({
            result: {
              uids: ['40123456'],
              '40123456': {
                uid: '40123456',
                title: 'Lancet Randomized Study',
                pubdate: '2025 Jan',
                fulljournalname: 'The Lancet',
                authors: [{ name: 'Wang Y' }],
                articleids: [{ idtype: 'doi', value: '10.1016/j.lancet.2025.777' }],
              },
            },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (url.startsWith('https://api.elsevier.com/content/article/doi/')) {
          const headers = new Headers(init?.headers);
          if (headers.get('X-ELS-APIKey') === secretKey) {
            return new Response(new Uint8Array(lancetPdf), {
              status: 200,
              headers: { 'Content-Type': 'application/pdf' },
            });
          }
        }
        return new Response('Not Found', { status: 404 });
      });

      writeLiteratureConfig(
        { defaultDiscipline: 'medicine', tdm: { elsevierApiKey: secretKey } },
        userDir,
      );
      const pmDeps: LiteratureRouteDeps = {
        userDir,
        ledger: new LiteratureLedgerService(),
        rateLimiter: new GlobalLiteratureRateLimiter(),
        fetchImpl: pmFetch,
      };
      const cPm = await callRoute('POST', '/api/plugins/literature/jobs', pmDeps, {
        kind: 'single',
        origin: 'user_specified',
        workspaceDir,
        items: [{ itemId: 'pm-lancet', rawQuery: 'Lancet Randomized Study', publisher: 'The Lancet' }],
      });
      const sPm = await waitForJobSettled((cPm.json.job as LiteratureJobRecord).jobId, pmDeps);
      expect(sPm.job.status).toBe('completed');
      expect(sPm.job.items[0].status).toBe('completed');
      expect(sPm.job.items[0].doi).toBe('10.1016/j.lancet.2025.777');
      expect(sPm.job.items[0].publisher).toBe('elsevier');

      // P2-1: default getGlobalLiteratureJobQueue injects a production executor and updates broadcast cleanly
      const globalQ = getGlobalLiteratureJobQueue();
      expect(typeof (globalQ as unknown as { executor?: unknown }).executor).toBe('function');
    } finally {
      rmSync(userDir, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
