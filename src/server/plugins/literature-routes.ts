/**
 * Unified HTTP route handler for `/api/plugins/literature/*` in the Global Sidecar
 * (ISS-042 Wave 1).
 *
 * Every endpoint enforces `guardLiteratureRequestOrigin` (blocks cross-origin /
 * cross-site browser requests) and NEVER returns plaintext API secrets.
 */

import {
  resolveLiteratureSourcesPlan,
  type LiteratureLedgerEntry,
} from '../../shared/literatureV2';
import { isLiteratureDiscipline } from '../../shared/literatureConfig';
import {
  collectLiteratureSecrets,
  readLiteratureConfig,
  readLiteratureConfigInternal,
  testLiteratureConnectivity,
  writeLiteratureConfig,
} from './literature-config';
import {
  getGlobalLiteratureLedger,
  resolvePapersDir,
  type LiteratureLedgerService,
} from './literature-ledger';
import {
  executeLiteratureProxyRequest,
  getAllowedLiteratureProxyDomains,
  type LiteratureProxyRequest,
} from './literature-proxy';
import {
  getGlobalLiteratureJobQueue,
  LiteratureJobQueueService,
  type CreateLiteratureJobInput,
} from './literature-queue';
import { createProductionLiteratureItemExecutor } from './literature-executor';
import {
  getGlobalLiteratureRateLimiter,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import {
  guardLiteratureRequestOrigin,
  scrubSecretsFromText,
} from './literature-security';
import { verifyPdfContent, type ExpectedPaperIdentity } from './literature-verifier';

export interface LiteratureRouteDeps {
  broadcast?: (event: string, data: unknown) => void;
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  jobQueue?: LiteratureJobQueueService;
  fetchImpl?: typeof fetch;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function safeErrorMessage(error: unknown, userDir?: string): string {
  const raw = error instanceof Error ? error.message : String(error);
  try {
    const secrets = collectLiteratureSecrets(readLiteratureConfigInternal(userDir).config);
    return scrubSecretsFromText(raw, secrets);
  } catch {
    return scrubSecretsFromText(raw);
  }
}

interface ScopedQueueCacheEntry {
  queue: LiteratureJobQueueService;
  ledger: LiteratureLedgerService;
  rateLimiter: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
}

const scopedJobQueues = new Map<string, ScopedQueueCacheEntry>();

function resolveRouteJobQueue(
  deps: LiteratureRouteDeps,
  ledger: LiteratureLedgerService,
  rateLimiter: GlobalLiteratureRateLimiter,
): LiteratureJobQueueService {
  const onBroadcast = deps.broadcast
    ? (event: 'literature:job-updated', payload: unknown) => deps.broadcast?.(event, payload)
    : undefined;

  if (deps.jobQueue) {
    deps.jobQueue.setOnBroadcast(onBroadcast);
    return deps.jobQueue;
  }

  const hasScopedOverride = Boolean(
    deps.userDir || deps.fetchImpl || deps.ledger || deps.rateLimiter,
  );
  if (hasScopedOverride) {
    const cacheKey = deps.userDir ?? '__default_scoped__';
    let cached = scopedJobQueues.get(cacheKey);
    if (
      !cached
      || cached.ledger !== ledger
      || cached.rateLimiter !== rateLimiter
      || cached.fetchImpl !== deps.fetchImpl
    ) {
      const executor = createProductionLiteratureItemExecutor({
        userDir: deps.userDir,
        ledger,
        rateLimiter,
        fetchImpl: deps.fetchImpl,
      });
      const queue = new LiteratureJobQueueService({
        userDir: deps.userDir,
        ledger,
        rateLimiter,
        executor,
        onBroadcast,
      });
      cached = { queue, ledger, rateLimiter, fetchImpl: deps.fetchImpl };
      scopedJobQueues.set(cacheKey, cached);
    } else {
      cached.queue.setOnBroadcast(onBroadcast);
    }
    return cached.queue;
  }

  return getGlobalLiteratureJobQueue({ onBroadcast });
}

export async function handleLiteratureRoutes(
  request: Request,
  url: URL,
  deps: LiteratureRouteDeps = {},
): Promise<Response | null> {
  const pathname = url.pathname;
  if (!pathname.startsWith('/api/plugins/literature')) {
    return null;
  }

  const originBlocked = guardLiteratureRequestOrigin(request);
  if (originBlocked) {
    return originBlocked;
  }

  const userDir = deps.userDir;
  const ledger = deps.ledger ?? getGlobalLiteratureLedger();
  const rateLimiter = deps.rateLimiter ?? getGlobalLiteratureRateLimiter();
  const jobQueue = resolveRouteJobQueue(deps, ledger, rateLimiter);

  // GET /api/plugins/literature/config — redacted view only (never returns plaintext secrets!)
  if (pathname === '/api/plugins/literature/config' && request.method === 'GET') {
    try {
      const state = readLiteratureConfig(userDir);
      return json({ success: true, ...state });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      console.error('[api/plugins/literature/config] GET error:', message);
      return json({ success: false, error: message }, 500);
    }
  }

  // PUT /api/plugins/literature/config — atomic persist, returns redacted view only
  if (pathname === '/api/plugins/literature/config' && request.method === 'PUT') {
    try {
      const body = (await request.json()) as unknown;
      const state = writeLiteratureConfig(body, userDir, { preserveOmittedSecrets: true });
      deps.broadcast?.('plugins:changed', { reason: 'literature-config', pluginId: 'literature' });
      return json({ success: true, ...state });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      console.error('[api/plugins/literature/config] PUT error:', message);
      return json({ success: false, error: message }, 500);
    }
  }

  // POST /api/plugins/literature/test — strict 2xx probe (no fake email)
  if (pathname === '/api/plugins/literature/test' && request.method === 'POST') {
    try {
      const body = (await request.json().catch(() => ({}))) as { config?: unknown };
      const result = await testLiteratureConnectivity(body.config, {
        userDir,
        fetchImpl: deps.fetchImpl,
        mergeStoredSecrets: true,
      });
      return json({ success: true, ...result });
    } catch (error) {
      const message = safeErrorMessage(error, userDir);
      console.error('[api/plugins/literature/test] POST error:', message);
      return json({ success: false, error: message }, 500);
    }
  }

  // GET /api/plugins/literature/sources — effective default search sources & fulltext pipeline order
  if (pathname === '/api/plugins/literature/sources' && request.method === 'GET') {
    const internal = readLiteratureConfigInternal(userDir).config;
    const rawDiscipline = url.searchParams.get('discipline');
    const discipline = isLiteratureDiscipline(rawDiscipline) ? rawDiscipline : undefined;
    const plan = resolveLiteratureSourcesPlan(internal, discipline);
    return json({
      success: true,
      ...plan,
      allowedProxyDomains: getAllowedLiteratureProxyDomains(),
    });
  }

  // GET /api/plugins/literature/ledger?workspace=<dir>
  if (pathname === '/api/plugins/literature/ledger' && request.method === 'GET') {
    const workspace = url.searchParams.get('workspace')?.trim();
    if (!workspace) {
      return json({ success: false, error: 'workspace query parameter is required' }, 400);
    }
    try {
      const papersDir = resolvePapersDir(workspace);
      const loaded = await ledger.load(papersDir);
      return json({ success: true, ...loaded });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/ledger/upsert — single-writer serialized upsert
  if (pathname === '/api/plugins/literature/ledger/upsert' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        workspace?: string;
        papersDir?: string;
        entry?: Partial<LiteratureLedgerEntry>;
      };
      const papersDir = body.papersDir?.trim()
        ? body.papersDir.trim()
        : body.workspace?.trim()
          ? resolvePapersDir(body.workspace.trim())
          : '';
      if (!papersDir || !body.entry || typeof body.entry !== 'object') {
        return json({ success: false, error: 'workspace/papersDir and entry are required' }, 400);
      }
      const saved = await ledger.upsertEntry(papersDir, body.entry);
      return json({ success: true, ...saved });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/ledger/verify-pdf — tri-state PDF content consistency check
  if (pathname === '/api/plugins/literature/ledger/verify-pdf' && request.method === 'POST') {
    try {
      const body = (await request.json()) as {
        pdfBase64?: string;
        expected?: ExpectedPaperIdentity;
        extractedText?: string;
        pageCount?: number;
        contentType?: string;
        status?: number;
        quarantineDir?: string;
        quarantineFileName?: string;
      };
      if (!body.pdfBase64 || typeof body.pdfBase64 !== 'string') {
        return json({ success: false, error: 'pdfBase64 is required' }, 400);
      }
      const buffer = Buffer.from(body.pdfBase64, 'base64');
      const verdict = verifyPdfContent(buffer, body.expected ?? {}, {
        extractedText: body.extractedText,
        pageCount: body.pageCount,
        contentType: body.contentType,
        status: body.status,
        quarantineDir: body.quarantineDir,
        quarantineFileName: body.quarantineFileName,
      });
      return json({ success: true, verdict });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/rate-limit — global cross-session publisher limiter snapshot
  if (pathname === '/api/plugins/literature/rate-limit' && request.method === 'GET') {
    const publisher = url.searchParams.get('publisher')?.trim();
    if (publisher) {
      return json({ success: true, state: rateLimiter.getPublisherState(publisher) });
    }
    return json({ success: true, publishers: rateLimiter.getSnapshot() });
  }

  // POST /api/plugins/literature/rate-limit/acquire
  if (pathname === '/api/plugins/literature/rate-limit/acquire' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { publisher?: string };
      if (!body.publisher?.trim()) {
        return json({ success: false, error: 'publisher is required' }, 400);
      }
      const slot = rateLimiter.acquireSlot(body.publisher);
      return json({ success: true, ...slot }, slot.allowed ? 200 : 429);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/rate-limit/cooldown
  if (pathname === '/api/plugins/literature/rate-limit/cooldown' && request.method === 'POST') {
    try {
      const body = (await request.json()) as { publisher?: string; retryAfterSeconds?: number };
      if (!body.publisher?.trim()) {
        return json({ success: false, error: 'publisher is required' }, 400);
      }
      const state = rateLimiter.recordRateLimitHit(body.publisher, {
        retryAfterSeconds: body.retryAfterSeconds,
      });
      return json({ success: true, state });
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // POST /api/plugins/literature/proxy — official-domain allowlist credentialed proxy (A15)
  if (pathname === '/api/plugins/literature/proxy' && request.method === 'POST') {
    try {
      const body = (await request.json()) as LiteratureProxyRequest;
      if (!body?.targetUrl || typeof body.targetUrl !== 'string') {
        return json({ success: false, error: 'targetUrl is required' }, 400);
      }
      const result = await executeLiteratureProxyRequest(body, {
        userDir,
        fetchImpl: deps.fetchImpl,
        rateLimiter,
      });
      return json({ success: result.ok, ...result }, result.ok ? 200 : result.status || 502);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // GET /api/plugins/literature/jobs
  if (pathname === '/api/plugins/literature/jobs' && request.method === 'GET') {
    return json({ success: true, jobs: jobQueue.listJobs() });
  }

  // POST /api/plugins/literature/jobs
  if (pathname === '/api/plugins/literature/jobs' && request.method === 'POST') {
    try {
      const body = (await request.json()) as CreateLiteratureJobInput;
      if (!body?.workspaceDir || !Array.isArray(body.items) || body.items.length === 0) {
        return json({ success: false, error: 'workspaceDir and non-empty items are required' }, 400);
      }
      const created = await jobQueue.createJob(body);
      return json({ success: true, ...created }, 201);
    } catch (error) {
      return json({ success: false, error: safeErrorMessage(error, userDir) }, 500);
    }
  }

  // Match /api/plugins/literature/jobs/:id[/:action]
  const jobMatch = pathname.match(/^\/api\/plugins\/literature\/jobs\/([^/]+)(?:\/([^/]+))?$/);
  if (jobMatch) {
    const jobId = decodeURIComponent(jobMatch[1]);
    const action = jobMatch[2];

    if (!action && request.method === 'GET') {
      const found = jobQueue.getJob(jobId);
      if (!found) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...found });
    }
    if (action === 'disambiguate' && request.method === 'POST') {
      const body = (await request.json()) as { itemId?: string; candidateId?: string | null };
      if (!body?.itemId) {
        return json({ success: false, error: 'itemId is required' }, 400);
      }
      const updated = await jobQueue.resolveDisambiguation(
        jobId,
        body.itemId,
        body.candidateId ?? null,
      );
      if (!updated) return json({ success: false, error: 'Job or ambiguous item not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'confirm' && request.method === 'POST') {
      const body = (await request.json()) as { selectedItemIds?: string[] };
      if (!Array.isArray(body?.selectedItemIds)) {
        return json({ success: false, error: 'selectedItemIds array is required' }, 400);
      }
      const updated = await jobQueue.confirmCandidateSelection(jobId, body.selectedItemIds);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'resume' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        publisher?: string;
        includeLoginNeeded?: boolean;
        includeRateLimited?: boolean;
        skipLoginNeeded?: boolean;
      };
      const updated = await jobQueue.resumeJob(jobId, body);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'skip-login' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        publisher?: string;
      };
      const updated = await jobQueue.skipLoginNeededItems(jobId, body);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
    if (action === 'cancel' && request.method === 'POST') {
      const updated = jobQueue.cancelJob(jobId);
      if (!updated) return json({ success: false, error: 'Job not found' }, 404);
      return json({ success: true, ...updated });
    }
  }

  return null;
}
