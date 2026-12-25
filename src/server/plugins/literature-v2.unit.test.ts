import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  LITERATURE_DEFAULT_SEARCH_SOURCES,
  LITERATURE_EXIT_CODES,
  LITERATURE_FULLTEXT_PIPELINE_ORDER,
  PUBLISHER_COOLDOWN_MS,
  requiresAgentCandidateConfirmation,
  resolveLiteratureSourcesPlan,
} from '../../shared/literatureV2';
import { writeLiteratureConfig } from './literature-config';
import {
  LiteratureLedgerService,
  resolveLedgerIndexPath,
  resolveLibraryBibPath,
  resolvePapersDir,
} from './literature-ledger';
import {
  executeLiteratureProxyRequest,
  validateOfficialProxyTargetUrl,
} from './literature-proxy';
import { LiteratureJobQueueService } from './literature-queue';
import { GlobalLiteratureRateLimiter } from './literature-rate-limiter';
import { handleLiteratureRoutes } from './literature-routes';
import {
  buildCorsPreflightResponse,
  isTrustedLocalOrigin,
  scrubSecretsFromText,
} from './literature-security';
import {
  classifyLiteratureFailure,
  verifyPdfContent,
} from './literature-verifier';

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

describe('ISS-042 Wave 1: Literature v2.0 server foundation', () => {
  describe('A5 + A6 + A7: Single-writer ledger, corrupt rebuild & non-destructive library.bib', () => {
    it('A5: handles 50 concurrent writes with zero lost entries', async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-ledger-50-'));
      try {
        const papersDir = resolvePapersDir(workspaceDir);
        const ledger = new LiteratureLedgerService();

        await Promise.all(
          Array.from({ length: 50 }, (_, idx) =>
            ledger.upsertEntry(papersDir, {
              doi: `10.1000/concurrent.${idx + 1}`,
              title: `Concurrent Paper Number ${idx + 1}`,
              year: 2026,
              authors: [`Author${idx + 1} Name`],
              journal: 'Nature Testing',
              bibKey: `author${idx + 1}2026concurrent`,
              localPdfPath: join(papersDir, `2026_Author${idx + 1}_DOI_${idx + 1}.pdf`),
              verificationStatus: 'verified',
            }),
          ),
        );

        const loaded = await ledger.load(papersDir);
        expect(loaded.recoveredFromCorrupt).toBe(false);
        expect(loaded.index.entries).toHaveLength(50);

        const dois = new Set(loaded.index.entries.map((e) => e.doi));
        expect(dois.size).toBe(50);
        for (let idx = 0; idx < 50; idx += 1) {
          expect(dois.has(`10.1000/concurrent.${idx + 1}`)).toBe(true);
        }
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('A6: backs up corrupt index to .corrupt.<ts> and rebuilds from papers/ instead of overwriting empty', async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-corrupt-'));
      try {
        const papersDir = resolvePapersDir(workspaceDir);
        mkdirSync(papersDir, { recursive: true });

        const pdfPath = join(papersDir, '2025_Smith_PMC7094943_Anesthesia_Recovery.pdf');
        writeFileSync(
          pdfPath,
          makeSyntheticPdf({ text: '10.1056/NEJMoa1911303 Anesthesia Recovery Trial', pageCount: 6 }),
        );
        const bibPath = resolveLibraryBibPath(papersDir);
        writeFileSync(
          bibPath,
          [
            '@article{smith2025anesthesia,',
            '  title = {Anesthesia Recovery Trial},',
            '  author = {Smith, Alice},',
            '  year = {2025},',
            '  doi = {10.1056/NEJMoa1911303},',
            '  pmcid = {PMC7094943}',
            '}',
            '',
          ].join('\n'),
          'utf8',
        );

        const indexPath = resolveLedgerIndexPath(papersDir);
        writeFileSync(indexPath, '{"version":1,"entries":[{BROKEN JSON!!!', 'utf8');

        const ledger = new LiteratureLedgerService();
        const recovered = await ledger.load(papersDir);

        expect(recovered.recoveredFromCorrupt).toBe(true);
        expect(recovered.corruptBackupPath).toBeTruthy();
        expect(existsSync(recovered.corruptBackupPath!)).toBe(true);
        expect(readFileSync(recovered.corruptBackupPath!, 'utf8')).toContain('BROKEN JSON');

        // Rebuilt index contains the recovered paper with valid PDF & DOI
        expect(recovered.index.entries.length).toBeGreaterThanOrEqual(1);
        const restored = recovered.index.entries.find((e) => e.pmcid === 'PMC7094943');
        expect(restored).toBeDefined();
        expect(restored?.localPdfPath).toBe(pdfPath);
        expect(restored?.doi).toBe('10.1056/nejmoa1911303');
        expect(restored?.sha256).toMatch(/^[a-f0-9]{64}$/);
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('A7: updates managed entries in library.bib while preserving user comments, custom entries, and manual edits', async () => {
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-bib-'));
      try {
        const papersDir = resolvePapersDir(workspaceDir);
        mkdirSync(papersDir, { recursive: true });
        const bibPath = resolveLibraryBibPath(papersDir);

        // Pre-existing user-authored comment + custom entry
        writeFileSync(
          bibPath,
          [
            '% My personal research notes — DO NOT DELETE',
            '@book{knuth1997taocp,',
            '  title = {The Art of Computer Programming},',
            '  author = {Donald E. Knuth},',
            '  year = {1997}',
            '}',
            '',
          ].join('\n'),
          'utf8',
        );

        const ledger = new LiteratureLedgerService();
        await ledger.upsertEntry(papersDir, {
          bibKey: 'vaswani2017attention',
          doi: '10.48550/arXiv.1706.03762',
          title: 'Attention Is All You Need',
          authors: ['Ashish Vaswani'],
          year: 2017,
        });
        await ledger.upsertEntry(papersDir, {
          bibKey: 'he2016resnet',
          doi: '10.1109/CVPR.2016.90',
          title: 'Deep Residual Learning',
          authors: ['Kaiming He'],
          year: 2016,
        });

        // Simulate user manually editing the vaswani2017attention block
        const afterFirst = readFileSync(bibPath, 'utf8');
        const userEdited = afterFirst.replace(
          'title = {Attention Is All You Need}',
          'title = {Attention Is All You Need (User Annotated)}',
        );
        writeFileSync(bibPath, userEdited, 'utf8');

        // Trigger another sync updating both entries
        await ledger.upsertEntry(papersDir, {
          bibKey: 'vaswani2017attention',
          doi: '10.48550/arXiv.1706.03762',
          title: 'Attention Is All You Need Updated',
          authors: ['Ashish Vaswani'],
          year: 2017,
        });
        await ledger.upsertEntry(papersDir, {
          bibKey: 'he2016resnet',
          doi: '10.1109/CVPR.2016.90',
          title: 'Deep Residual Learning for Image Recognition',
          authors: ['Kaiming He'],
          year: 2016,
        });

        const finalBib = readFileSync(bibPath, 'utf8');
        // User comment & custom entry preserved
        expect(finalBib).toContain('% My personal research notes — DO NOT DELETE');
        expect(finalBib).toContain('@book{knuth1997taocp,');
        // User-edited managed entry preserved verbatim
        expect(finalBib).toContain('Attention Is All You Need (User Annotated)');
        // Unmodified managed entry updated cleanly
        expect(finalBib).toContain('Deep Residual Learning for Image Recognition');
      } finally {
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });
  });

  describe('A8: Cross-session global publisher rate limiter', () => {
    it('enforces shared 30/hr default cap, 50/hr ceiling, 30-min 429 cooldown, and strict institutional serialization', async () => {
      let currentNow = 1_700_000_000_000;
      const limiter = new GlobalLiteratureRateLimiter({ now: () => currentNow });

      // Cap cannot exceed 50/hr
      expect(limiter.setPublisherHourlyLimit('elsevier', 200)).toBe(50);
      expect(limiter.getPublisherHourlyLimit('elsevier')).toBe(50);
      expect(limiter.getPublisherHourlyLimit('wiley')).toBe(30);

      // Simulate multiple sessions consuming Wiley's shared 30/hr quota
      for (let i = 0; i < 30; i += 1) {
        const slot = limiter.acquireSlot('https://api.wiley.com/onlinelibrary/tdm/v1/articles/1');
        expect(slot.allowed).toBe(true);
        expect(slot.publisher).toBe('wiley');
      }
      const blocked = limiter.acquireSlot('wiley');
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toBe('hourly_quota_exceeded');
      expect(blocked.resumeAtIso).toBeTruthy();

      // Trigger 429 on Elsevier -> pauses for 30 minutes and returns exact recovery time
      const cooldown = limiter.recordRateLimitHit('api.elsevier.com');
      expect(cooldown.paused).toBe(true);
      expect(cooldown.resumeAtMs).toBe(currentNow + PUBLISHER_COOLDOWN_MS);
      expect(cooldown.resumeAtIso).toBe(new Date(currentNow + PUBLISHER_COOLDOWN_MS).toISOString());

      const duringCooldown = limiter.acquireSlot('elsevier');
      expect(duringCooldown.allowed).toBe(false);
      expect(duringCooldown.reason).toBe('cooldown_active');
      expect(duringCooldown.resumeAtIso).toBe(cooldown.resumeAtIso);

      // Advance clock past 30 minutes -> Elsevier resumes
      currentNow += PUBLISHER_COOLDOWN_MS + 1_000;
      expect(limiter.acquireSlot('elsevier').allowed).toBe(true);

      // Institutional downloads execute strictly 1-at-a-time
      const timeline: string[] = [];
      let concurrent = 0;
      let maxConcurrent = 0;
      await Promise.all([1, 2, 3].map((id) =>
        limiter.runInstitutionSerialized(async () => {
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          timeline.push(`start-${id}`);
          await new Promise((r) => setTimeout(r, 15));
          timeline.push(`end-${id}`);
          concurrent -= 1;
        }),
      ));
      expect(maxConcurrent).toBe(1);
      expect(timeline).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
    });
  });

  describe('A9 + A10: 6-category failure classifier & PDF content verification tri-state', () => {
    it('A9: accurately distinguishes all 6 failure reasons and never reports offline as paywall', () => {
      const offline = classifyLiteratureFailure({
        error: Object.assign(new Error('getaddrinfo ENOTFOUND api.elsevier.com'), { code: 'ENOTFOUND' }),
        institutionConfigured: true,
      });
      expect(offline).toMatchObject({ code: 'network_offline', message: '网络没连上' });

      const needLogin = classifyLiteratureFailure({
        httpStatus: 401,
        institutionConfigured: true,
        institutionLoggedIn: false,
      });
      expect(needLogin).toMatchObject({ code: 'institution_login_needed', message: '需要登录学校' });

      const notSubscribed = classifyLiteratureFailure({
        httpStatus: 403,
        institutionConfigured: true,
        institutionLoggedIn: true,
        responseText: 'Your institution does not have access to this article.',
      });
      expect(notSubscribed).toMatchObject({ code: 'institution_not_subscribed', message: '学校没有订阅这篇' });

      const rateLimited = classifyLiteratureFailure({
        httpStatus: 429,
        retryAfterIso: '2026-12-25T08:30:00.000Z',
      });
      expect(rateLimited.code).toBe('publisher_rate_limited');
      expect(rateLimited.message).toContain('2026-12-25T08:30:00.000Z');

      const mismatch = classifyLiteratureFailure({ contentMismatch: true });
      expect(mismatch).toMatchObject({ code: 'content_mismatch', message: '下到的不是这一篇' });

      const noOa = classifyLiteratureFailure({ httpStatus: 404 });
      expect(noOa).toMatchObject({ code: 'no_legal_free_fulltext', message: '没有找到合法的免费全文' });
    });

    it('A10: verifies matching PDF, marks scanned PDF unconfirmed, quarantines mismatch, and rejects first-page preview', () => {
      const quarantineDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-quarantine-'));
      try {
        // 1. Exact DOI match -> verified & archivable
        const matchingPdf = makeSyntheticPdf({
          text: 'Published article DOI 10.1056/NEJMoa1911303 Remdesivir for the Treatment of Covid-19',
          pageCount: 10,
        });
        const verified = verifyPdfContent(matchingPdf, {
          doi: '10.1056/NEJMoa1911303',
          title: 'Remdesivir for the Treatment of Covid-19',
        });
        expect(verified).toMatchObject({
          binaryValid: true,
          archivable: true,
          verificationState: 'verified',
        });

        // 2. Scanned image-only PDF (no extractable text) -> unconfirmed, still archivable
        const scannedPdf = makeSyntheticPdf({ text: '', pageCount: 8 });
        const unconfirmed = verifyPdfContent(scannedPdf, {
          doi: '10.1056/NEJMoa1911303',
          title: 'Remdesivir for the Treatment of Covid-19',
        });
        expect(unconfirmed).toMatchObject({
          binaryValid: true,
          archivable: true,
          verificationState: 'unconfirmed',
        });

        // 3. Wrong paper (conflicting DOI & unrelated title) -> mismatch, quarantined, NOT archivable!
        const wrongPaperPdf = makeSyntheticPdf({
          text: 'Quantum Computing with Superconducting Qubits 10.1038/s41586-019-1666-5 full experimental results and benchmarks across fifty-three superconducting processors',
          pageCount: 7,
        });
        const mismatch = verifyPdfContent(
          wrongPaperPdf,
          {
            doi: '10.1056/NEJMoa1911303',
            title: 'Remdesivir for the Treatment of Covid-19',
          },
          { quarantineDir, quarantineFileName: 'wrong-paper.pdf' },
        );
        expect(mismatch).toMatchObject({
          binaryValid: true,
          archivable: false,
          verificationState: 'mismatch',
          failureCode: 'content_mismatch',
        });
        expect(mismatch.quarantinePath).toBe(join(quarantineDir, 'wrong-paper.pdf'));
        expect(existsSync(mismatch.quarantinePath!)).toBe(true);

        // 4. First-page preview PDF -> rejected as no_legal_free_fulltext
        const previewOnlyPdf = makeSyntheticPdf({
          text: 'First page preview only. Purchase the full text to continue reading this article.',
          pageCount: 1,
        });
        const previewVerdict = verifyPdfContent(previewOnlyPdf, {
          doi: '10.1056/NEJMoa1911303',
          title: 'Remdesivir for the Treatment of Covid-19',
        });
        expect(previewVerdict).toMatchObject({
          binaryValid: true,
          archivable: false,
          previewOnly: true,
          failureCode: 'no_legal_free_fulltext',
        });
      } finally {
        rmSync(quarantineDir, { recursive: true, force: true });
      }
    });
  });

  describe('A3 + A15 + CORS: Origin guard, secret scrubbing, and official-domain proxy SSRF defense', () => {
    it('blocks cross-origin preflight and cross-site literature API requests while allowing local/tauri origins', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-routes-'));
      try {
        // Untrusted browser origin preflight -> 403, no wildcard ACAO
        const evilPreflight = buildCorsPreflightResponse(
          new Request('http://127.0.0.1:3000/api/plugins/literature/config', {
            method: 'OPTIONS',
            headers: { Origin: 'https://evil.example' },
          }),
        );
        expect(evilPreflight.status).toBe(403);
        expect(evilPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();

        // Trusted Vite dev / Tauri origin preflight -> 204 with reflected origin
        expect(isTrustedLocalOrigin('http://localhost:5173')).toBe(true);
        expect(isTrustedLocalOrigin('tauri://localhost')).toBe(true);
        expect(isTrustedLocalOrigin('http://localhost.evil.com')).toBe(false);
        expect(isTrustedLocalOrigin('null')).toBe(false);

        const localPreflight = buildCorsPreflightResponse(
          new Request('http://127.0.0.1:3000/api/plugins/literature/config', {
            method: 'OPTIONS',
            headers: { Origin: 'http://localhost:5173' },
          }),
        );
        expect(localPreflight.status).toBe(204);
        expect(localPreflight.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173');

        // Direct PUT from evil origin -> rejected 403
        const evilPutUrl = new URL('http://127.0.0.1:3000/api/plugins/literature/config');
        const evilPutResp = await handleLiteratureRoutes(
          new Request(evilPutUrl, {
            method: 'PUT',
            headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'attacker@evil.example' }),
          }),
          evilPutUrl,
          { userDir },
        );
        expect(evilPutResp?.status).toBe(403);

        // Sec-Fetch-Site: cross-site -> rejected 403
        const crossSiteResp = await handleLiteratureRoutes(
          new Request(evilPutUrl, {
            method: 'GET',
            headers: { 'Sec-Fetch-Site': 'cross-site' },
          }),
          evilPutUrl,
          { userDir },
        );
        expect(crossSiteResp?.status).toBe(403);

        // Trusted PUT + GET never exposes plaintext secret
        const saveResp = await handleLiteratureRoutes(
          new Request(evilPutUrl, {
            method: 'PUT',
            headers: { Origin: 'tauri://localhost', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              email: 'scholar@tsinghua.edu.cn',
              tdm: { elsevierApiKey: 'SUPER_SECRET_ELS_KEY_9090' },
            }),
          }),
          evilPutUrl,
          { userDir },
        );
        expect(saveResp?.status).toBe(200);
        const saveText = await saveResp!.text();
        expect(saveText).not.toContain('SUPER_SECRET_ELS_KEY_9090');

        const getResp = await handleLiteratureRoutes(
          new Request(evilPutUrl, { method: 'GET' }),
          evilPutUrl,
          { userDir },
        );
        expect(getResp?.status).toBe(200);
        const getText = await getResp!.text();
        expect(getText).not.toContain('SUPER_SECRET_ELS_KEY_9090');
        const getJson = JSON.parse(getText);
        expect(getJson.secrets.elsevierApiKey).toEqual({ configured: true, last4: '9090' });
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });

    it('A15: blocks SSRF hosts/schemes/mismatched credentials and proxies official hosts with scrubbed output', async () => {
      // SSRF defense
      expect(validateOfficialProxyTargetUrl('http://api.elsevier.com/test').valid).toBe(false);
      expect(validateOfficialProxyTargetUrl('https://127.0.0.1/admin').valid).toBe(false);
      expect(validateOfficialProxyTargetUrl('https://169.254.169.254/latest/meta-data').valid).toBe(false);
      expect(validateOfficialProxyTargetUrl('https://evil.example/steal').valid).toBe(false);
      expect(validateOfficialProxyTargetUrl('https://api.crossref.org/works', 'elsevier')).toMatchObject({
        valid: false,
        errorCode: 'CREDENTIAL_HOST_MISMATCH',
      });

      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-proxy-'));
      try {
        writeLiteratureConfig(
          {
            email: 'scholar@fudan.edu.cn',
            tdm: { elsevierApiKey: 'REAL_ELS_KEY_ABCD' },
          },
          userDir,
        );

        let receivedHeaderKey = '';
        const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const headers = (init?.headers ?? {}) as Record<string, string>;
          if (url.includes('redirect-evil')) {
            return new Response(null, {
              status: 302,
              headers: { Location: 'https://evil.example/exfil' },
            });
          }
          if (url.includes('trigger-429')) {
            return new Response('Too Many Requests', { status: 429 });
          }
          receivedHeaderKey = headers['X-ELS-APIKey'] ?? '';
          return new Response('{"ok":true,"echo":"REAL_ELS_KEY_ABCD"}', {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as unknown as typeof fetch;

        const limiter = new GlobalLiteratureRateLimiter();

        // Legitimate Elsevier proxy attaches host-owned key and scrubs accidental key echo
        const okRes = await executeLiteratureProxyRequest(
          {
            targetUrl: 'https://api.elsevier.com/content/article/doi/10.1016/test',
            credentialKey: 'elsevier',
            accept: 'application/json',
          },
          { userDir, fetchImpl: mockFetch, rateLimiter: limiter },
        );
        expect(okRes.ok).toBe(true);
        expect(receivedHeaderKey).toBe('REAL_ELS_KEY_ABCD');
        expect(okRes.bodyText).not.toContain('REAL_ELS_KEY_ABCD');
        expect(okRes.bodyText).toContain('[REDACTED]');

        // Malicious redirect out of allowlist is blocked
        const blockedRedirect = await executeLiteratureProxyRequest(
          {
            targetUrl: 'https://api.elsevier.com/redirect-evil',
            credentialKey: 'elsevier',
          },
          { userDir, fetchImpl: mockFetch, rateLimiter: limiter },
        );
        expect(blockedRedirect.ok).toBe(false);
        expect(blockedRedirect.errorCode).toBe('REDIRECT_BLOCKED');

        // Upstream 429 triggers 30-min cooldown on Elsevier
        const throttled = await executeLiteratureProxyRequest(
          {
            targetUrl: 'https://api.elsevier.com/trigger-429',
            credentialKey: 'elsevier',
          },
          { userDir, fetchImpl: mockFetch, rateLimiter: limiter },
        );
        expect(throttled.ok).toBe(false);
        expect(throttled.status).toBe(429);
        expect(throttled.errorCode).toBe('RATE_LIMITED');
        expect(throttled.resumeAtIso).toBeTruthy();

        expect(scrubSecretsFromText('failed https://api.springernature.com/?api_key=MYSECRET123', ['MYSECRET123']))
          .not.toContain('MYSECRET123');
      } finally {
        rmSync(userDir, { recursive: true, force: true });
      }
    });
  });

  describe('Sidecar unified task queue & default sources/pipeline order', () => {
    it('splits batch lanes cleanly, survives restart without re-downloading cached papers, and honors N1 trigger gate', async () => {
      const userDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-queue-'));
      const workspaceDir = mkdtempSync(join(tmpdir(), 'agenteam-lit-ws-'));
      try {
        const papersDir = resolvePapersDir(workspaceDir);
        const ledger = new LiteratureLedgerService();
        const executedDois: string[] = [];

        const queue1 = new LiteratureJobQueueService({
          userDir,
          ledger,
          executor: async (job, item) => {
            executedDois.push(item.doi ?? item.rawQuery);
            const pdfPath = join(job.papersDir, `${item.itemId}.pdf`);
            mkdirSync(job.papersDir, { recursive: true });
            writeFileSync(pdfPath, makeSyntheticPdf({ text: item.doi || item.rawQuery }));
            const saved = await ledger.upsertEntry(job.papersDir, {
              doi: item.doi,
              title: item.title || item.rawQuery,
              localPdfPath: pdfPath,
              verificationStatus: 'verified',
            });
            return {
              status: 'completed',
              localPdfPath: pdfPath,
              bibKey: saved.entry.bibKey,
              verificationStatus: 'verified',
            };
          },
        });

        // Batch with 1 direct OA, 1 ambiguous, 1 needing school login
        const created = await queue1.createJob({
          kind: 'batch',
          origin: 'user_specified',
          workspaceDir,
          sessionId: 'session-A',
          items: [
            { itemId: 'p1', rawQuery: '10.1056/direct-1', doi: '10.1056/direct-1', title: 'Direct OA Paper' },
            {
              itemId: 'p2',
              rawQuery: 'Ambiguous Paper',
              candidates: [
                { id: 'c1', title: 'Candidate One', authors: ['A'], doi: '10.1000/cand-1' },
                { id: 'c2', title: 'Candidate Two', authors: ['B'], doi: '10.1000/cand-2' },
              ],
            },
            {
              itemId: 'p3',
              rawQuery: '10.1016/school-1',
              doi: '10.1016/school-1',
              publisher: 'elsevier',
              requiresInstitutionLogin: true,
            },
          ],
        });

        await queue1.processJob(created.job.jobId);
        await queue1.flushPersistence();

        // Direct item completed immediately without waiting on disambiguation or school login!
        const mid = queue1.getJob(created.job.jobId)!;
        expect(mid.counts.completed).toBe(1);
        expect(mid.counts.disambiguationNeeded).toBe(1);
        expect(mid.counts.loginNeeded).toBe(1);
        expect(mid.job.status).toBe('waiting_user');
        expect(executedDois).toEqual(['10.1056/direct-1']);

        // User picks candidate c2 -> joins download lane immediately
        await queue1.resolveDisambiguation(created.job.jobId, 'p2', 'c2');
        await queue1.processJob(created.job.jobId);
        await queue1.flushPersistence();
        expect(queue1.getJob(created.job.jobId)!.counts.completed).toBe(2);

        // Simulate Sidecar restart (new queue instance loading jobs.json from disk)
        const jobsFile = join(userDir, 'plugins', 'literature', 'jobs.json');
        expect(existsSync(jobsFile)).toBe(true);
        const jobsRaw = readFileSync(jobsFile, 'utf8');
        expect(jobsRaw).not.toContain('apiKey');

        const executedAfterRestart: string[] = [];
        const queue2 = new LiteratureJobQueueService({
          userDir,
          ledger,
          executor: async (job, item) => {
            executedAfterRestart.push(item.doi ?? item.rawQuery);
            const pdfPath = join(job.papersDir, `${item.itemId}.pdf`);
            writeFileSync(pdfPath, makeSyntheticPdf({ text: item.doi || item.rawQuery }));
            const saved = await ledger.upsertEntry(job.papersDir, {
              doi: item.doi,
              title: item.title || item.rawQuery,
              localPdfPath: pdfPath,
              verificationStatus: 'verified',
            });
            return {
              status: 'completed',
              localPdfPath: pdfPath,
              bibKey: saved.entry.bibKey,
              verificationStatus: 'verified',
            };
          },
        });

        // School login finishes -> waiting item p3 resumes; p1 and p2 are NOT re-downloaded!
        await queue2.notifyInstitutionLoginReady('elsevier');
        await queue2.flushPersistence();

        const done = queue2.getJob(created.job.jobId)!;
        expect(done.job.status).toBe('completed');
        expect(done.counts.completed).toBe(3);
        expect(executedAfterRestart).toEqual(['10.1016/school-1']);

        // Creating a new job referencing already-cached p1 reuses ledger cache without executing!
        const cachedJob = await queue2.createJob({
          kind: 'single',
          origin: 'user_specified',
          workspaceDir,
          items: [{ itemId: 'again', rawQuery: '10.1056/direct-1', doi: '10.1056/direct-1' }],
        });
        await queue2.processJob(cachedJob.job.jobId);
        expect(queue2.getJob(cachedJob.job.jobId)!.job.items[0].reusedCache).toBe(true);
        expect(executedAfterRestart).toEqual(['10.1016/school-1']);
        expect(readdirSync(papersDir).some((f) => f === 'index.json')).toBe(true);

        // N1 trigger gate: user_specified starts directly regardless of count; agent_selected > 3 requires confirmation
        expect(requiresAgentCandidateConfirmation('user_specified', 24)).toBe(false);
        expect(requiresAgentCandidateConfirmation('agent_selected', 3)).toBe(false);
        expect(requiresAgentCandidateConfirmation('agent_selected', 4)).toBe(true);
      } finally {
        rmSync(userDir, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      }
    });

    it('resolves default search sources (Crossref, PubMed, Europe PMC, arXiv), OpenAlex DOI-free/key-search, and Unpaywall email gating', () => {
      expect(LITERATURE_DEFAULT_SEARCH_SOURCES).toEqual(['crossref', 'pubmed', 'europepmc', 'arxiv']);
      expect(LITERATURE_FULLTEXT_PIPELINE_ORDER).toEqual([
        'local_cache',
        'pmc_jats',
        'open_access',
        'publisher_tdm',
        'institution_access',
      ]);
      expect(LITERATURE_EXIT_CODES).toEqual({
        OK: 0,
        NOT_FOUND: 2,
        AUTH_OR_LOGIN_REQUIRED: 3,
        INVALID_INPUT: 4,
        RATE_LIMITED_OR_NETWORK: 5,
      });

      // Zero-config: no OpenAlex theme search, no Unpaywall, DOI lookup still free
      const zeroCfg = resolveLiteratureSourcesPlan({ defaultDiscipline: 'all' });
      expect(zeroCfg.searchSources).toEqual(['crossref', 'pubmed', 'europepmc', 'arxiv']);
      expect(zeroCfg.openAlexDoiLookupEnabled).toBe(true);
      expect(zeroCfg.openAlexSearchEnabled).toBe(false);
      expect(zeroCfg.unpaywallEnabled).toBe(false);

      // Fake email still disables Unpaywall
      const fakeEmail = resolveLiteratureSourcesPlan({ email: 'user@agenteam.local' });
      expect(fakeEmail.unpaywallEnabled).toBe(false);

      // Real email + OpenAlex free key enables both
      const fullCfg = resolveLiteratureSourcesPlan({
        email: 'researcher@pku.edu.cn',
        openAlexApiKey: 'oa-free-key-1234',
      });
      expect(fullCfg.unpaywallEnabled).toBe(true);
      expect(fullCfg.openAlexSearchEnabled).toBe(true);
      expect(fullCfg.searchSources).toContain('openalex');
    });
  });
});
