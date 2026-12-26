/**
 * Global Sidecar unified Literature Task Queue (ISS-042 Wave 1 / §3.1, §3.2, §3.5):
 *
 * - Owns all single-paper, batch-list, and search-candidate download jobs in the
 *   Global Sidecar so switching sessions never interrupts progress.
 * - Batch parallel split: direct-downloadable papers start immediately without
 *   waiting on ambiguous items (`disambiguation_needed`) or institutional login
 *   items (`login_needed`).
 * - Restart resume without re-downloading: persists job state atomically to
 *   `~/.agenteam/plugins/literature/jobs.json` (with `.corrupt.<ts>` recovery);
 *   on restart, resets interrupted `downloading` items to `queued` and skips any
 *   item already present in the single-writer `LiteratureLedgerService`.
 * - Zero plaintext secrets in job files or SSE progress events.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getLiteratureFailureDisplay,
  requiresAgentCandidateConfirmation,
  summarizeLiteratureJobCounts,
  type LiteratureDisambiguationCandidate,
  type LiteratureJobCounts,
  type LiteratureJobItem,
  type LiteratureJobKind,
  type LiteratureJobRecord,
  type LiteratureJobStatus,
} from '../../shared/literatureV2';
import { getAgenTeamUserDir } from '../utils/project-user-config-sync';
import {
  collectLiteratureSecrets,
  readLiteratureConfigInternal,
} from './literature-config';
import {
  getGlobalLiteratureLedger,
  resolvePapersDir,
  type LiteratureLedgerService,
} from './literature-ledger';
import {
  getGlobalLiteratureRateLimiter,
  normalizePublisherKey,
  type GlobalLiteratureRateLimiter,
} from './literature-rate-limiter';
import { scrubSecretsFromText } from './literature-security';
import {
  createProductionLiteratureItemExecutor,
  type LiteratureItemExecutionOutcome,
  type LiteratureItemExecutor,
} from './literature-executor';

export type { LiteratureItemExecutionOutcome, LiteratureItemExecutor };

export interface CreateLiteratureJobItemInput {
  itemId?: string;
  rawQuery: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  title?: string;
  authors?: string[];
  year?: number | string | null;
  journal?: string;
  publisher?: string;
  landingUrl?: string;
  /** Pre-classified ambiguous candidates (if >1, item starts in `disambiguation_needed`). */
  candidates?: LiteratureDisambiguationCandidate[];
  /** Explicit initial lane override (e.g. `login_needed` when known paywall requires school SSO). */
  requiresInstitutionLogin?: boolean;
}

export interface CreateLiteratureJobInput {
  kind: LiteratureJobKind;
  origin?: 'user_specified' | 'agent_selected';
  workspaceDir: string;
  sessionId?: string;
  items: CreateLiteratureJobItemInput[];
  /** For `search` candidate confirmation flows, caller can explicitly approve execution. */
  confirmed?: boolean;
}

export type LiteratureJobBroadcast = (
  event: 'literature:job-updated',
  payload: { job: LiteratureJobRecord; counts: LiteratureJobCounts },
) => void;

interface PersistedJobsStore {
  version: number;
  updatedAt: string;
  jobs: LiteratureJobRecord[];
}

const MAX_RETAINED_JOBS = 100;

function atomicWriteJson(targetPath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

function computeJobStatus(
  items: readonly LiteratureJobItem[],
  cancelled: boolean,
  requiresConfirmation: boolean,
): LiteratureJobStatus {
  if (cancelled) return 'cancelled';
  if (requiresConfirmation) return 'waiting_user';

  let hasActive = false;
  let hasWaitingUser = false;
  for (const item of items) {
    if (item.status === 'queued' || item.status === 'downloading') {
      hasActive = true;
    } else if (
      item.status === 'disambiguation_needed' ||
      item.status === 'login_needed' ||
      item.status === 'rate_limited'
    ) {
      hasWaitingUser = true;
    }
  }
  if (hasActive) return 'running';
  if (hasWaitingUser) return 'waiting_user';
  return 'completed';
}

export class LiteratureJobQueueService {
  private readonly userDir: string;
  private readonly storePath: string;
  private readonly ledger: LiteratureLedgerService;
  private readonly rateLimiter: GlobalLiteratureRateLimiter;
  private readonly executor?: LiteratureItemExecutor;
  private onBroadcast?: LiteratureJobBroadcast;
  private readonly jobs = new Map<string, LiteratureJobRecord>();
  private readonly runningJobs = new Map<string, Promise<LiteratureJobRecord | null>>();
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options?: {
    userDir?: string;
    storePath?: string;
    ledger?: LiteratureLedgerService;
    rateLimiter?: GlobalLiteratureRateLimiter;
    executor?: LiteratureItemExecutor;
    onBroadcast?: LiteratureJobBroadcast;
  }) {
    const userDir = options?.userDir ?? getAgenTeamUserDir();
    this.userDir = userDir;
    this.storePath = options?.storePath ?? path.join(userDir, 'plugins', 'literature', 'jobs.json');
    this.ledger = options?.ledger ?? getGlobalLiteratureLedger();
    this.rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
    this.executor = options?.executor;
    this.onBroadcast = options?.onBroadcast;
    this.reloadFromDisk();
  }

  setOnBroadcast(onBroadcast?: LiteratureJobBroadcast): void {
    this.onBroadcast = onBroadcast;
  }

  async waitForIdle(jobId?: string): Promise<void> {
    if (jobId) {
      while (this.runningJobs.has(jobId)) {
        await this.runningJobs.get(jobId);
      }
    } else {
      while (this.runningJobs.size > 0) {
        await Promise.all([...this.runningJobs.values()]);
      }
    }
    await this.flushPersistence();
  }

  /**
   * Load persisted jobs on startup/restart. Any item caught mid-`downloading`
   * during a crash/restart resets to `queued` so it resumes cleanly without
   * duplicating already-completed items.
   */
  reloadFromDisk(): { recoveredFromCorrupt: boolean; corruptBackupPath?: string } {
    this.jobs.clear();
    if (!fs.existsSync(this.storePath)) {
      return { recoveredFromCorrupt: false };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.storePath, 'utf8')) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { jobs?: unknown }).jobs)
      ) {
        const list = (parsed as PersistedJobsStore).jobs;
        const nowIso = new Date().toISOString();
        for (const job of list) {
          if (!job || typeof job.jobId !== 'string' || !Array.isArray(job.items)) continue;
          const normalizedItems: LiteratureJobItem[] = job.items.map((item) =>
            item.status === 'downloading'
              ? { ...item, status: 'queued', updatedAt: nowIso }
              : { ...item },
          );
          const status = computeJobStatus(
            normalizedItems,
            job.status === 'cancelled',
            Boolean(job.requiresConfirmation),
          );
          this.jobs.set(job.jobId, {
            ...job,
            status,
            items: normalizedItems,
          });
        }
        return { recoveredFromCorrupt: false };
      }
    } catch {
      // Corrupt jobs store -> back up and reset cleanly.
    }

    const backupPath = `${this.storePath}.corrupt.${Date.now()}`;
    fs.copyFileSync(this.storePath, backupPath);
    atomicWriteJson(this.storePath, {
      version: 1,
      updatedAt: new Date().toISOString(),
      jobs: [],
    });
    return { recoveredFromCorrupt: true, corruptBackupPath: backupPath };
  }

  private schedulePersist(): void {
    const snapshot: PersistedJobsStore = {
      version: 1,
      updatedAt: new Date().toISOString(),
      jobs: [...this.jobs.values()]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_RETAINED_JOBS),
    };
    this.persistChain = this.persistChain
      .then(() => {
        atomicWriteJson(this.storePath, snapshot);
      })
      .catch((error) => {
        console.warn('[literature-queue] Failed to persist jobs snapshot:', error);
      });
  }

  async flushPersistence(): Promise<void> {
    await this.persistChain;
  }

  private emitUpdate(job: LiteratureJobRecord): void {
    this.schedulePersist();
    if (this.onBroadcast) {
      this.onBroadcast('literature:job-updated', {
        job: this.cloneJob(job),
        counts: summarizeLiteratureJobCounts(job.items),
      });
    }
  }

  private cloneJob(job: LiteratureJobRecord): LiteratureJobRecord {
    return {
      ...job,
      items: job.items.map((item) => ({
        ...item,
        ...(item.authors ? { authors: [...item.authors] } : {}),
        ...(item.candidates ? { candidates: item.candidates.map((c) => ({ ...c, authors: [...c.authors] })) } : {}),
      })),
    };
  }

  listJobs(): Array<{ job: LiteratureJobRecord; counts: LiteratureJobCounts }> {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => ({
        job: this.cloneJob(job),
        counts: summarizeLiteratureJobCounts(job.items),
      }));
  }

  getJob(jobId: string): { job: LiteratureJobRecord; counts: LiteratureJobCounts } | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Create a job and immediately split items into parallel lanes:
   * - Direct items -> `queued` (start immediately unless agent-selected > 3 unconfirmed)
   * - Ambiguous items (`candidates.length > 1`) -> `disambiguation_needed`
   * - Known school-login items -> `login_needed`
   */
  async createJob(input: CreateLiteratureJobInput): Promise<{
    job: LiteratureJobRecord;
    counts: LiteratureJobCounts;
  }> {
    const nowIso = new Date().toISOString();
    const jobId = `litjob_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const origin = input.origin ?? 'user_specified';
    const workspaceDir = path.resolve(input.workspaceDir);
    const papersDir = resolvePapersDir(workspaceDir);

    const needsConfirm =
      !input.confirmed && requiresAgentCandidateConfirmation(origin, input.items.length);

    const items: LiteratureJobItem[] = [];
    for (let idx = 0; idx < input.items.length; idx += 1) {
      const raw = input.items[idx];
      const itemId = raw.itemId || `item_${idx + 1}`;
      const isAmbiguous = Array.isArray(raw.candidates) && raw.candidates.length > 1;
      const initialStatus = isAmbiguous
        ? 'disambiguation_needed'
        : raw.requiresInstitutionLogin
          ? 'login_needed'
          : 'queued';

      items.push({
        itemId,
        rawQuery: raw.rawQuery,
        ...(raw.doi ? { doi: raw.doi } : {}),
        ...(raw.pmid ? { pmid: raw.pmid } : {}),
        ...(raw.pmcid ? { pmcid: raw.pmcid } : {}),
        ...(raw.arxivId ? { arxivId: raw.arxivId } : {}),
        ...(raw.title ? { title: raw.title } : {}),
        ...(raw.authors ? { authors: [...raw.authors] } : {}),
        ...(raw.year !== undefined ? { year: raw.year } : {}),
        ...(raw.journal ? { journal: raw.journal } : {}),
        ...(raw.publisher ? { publisher: normalizePublisherKey(raw.publisher) } : {}),
        ...(raw.landingUrl ? { landingUrl: raw.landingUrl } : {}),
        ...(raw.candidates ? { candidates: raw.candidates } : {}),
        status: initialStatus,
        ...(initialStatus === 'login_needed'
          ? {
              failureCode: 'institution_login_needed',
              failureMessage: getLiteratureFailureDisplay('institution_login_needed').message,
            }
          : {}),
        updatedAt: nowIso,
      });
    }

    const job: LiteratureJobRecord = {
      jobId,
      kind: input.kind,
      origin,
      workspaceDir,
      papersDir,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      status: computeJobStatus(items, false, needsConfirm),
      requiresConfirmation: needsConfirm,
      createdAt: nowIso,
      updatedAt: nowIso,
      items,
    };

    this.jobs.set(jobId, job);
    this.emitUpdate(job);

    if (!needsConfirm && this.executor) {
      void this.processJob(jobId);
    }

    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Confirm selected items on an agent-selected candidate job (>3 items).
   */
  async confirmCandidateSelection(
    jobId: string,
    selectedItemIds: readonly string[],
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const selectedSet = new Set(selectedItemIds);
    const nowIso = new Date().toISOString();
    for (const item of job.items) {
      if (!selectedSet.has(item.itemId) && item.status === 'queued') {
        item.status = 'skipped';
        item.updatedAt = nowIso;
      }
    }
    job.requiresConfirmation = false;
    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, false);
    this.emitUpdate(job);

    if (this.executor) {
      void this.processJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Resolve an ambiguous item in a running/waiting batch job without blocking
   * any other item. Passing `candidateId: null` marks the item skipped ("都不是").
   */
  async resolveDisambiguation(
    jobId: string,
    itemId: string,
    candidateId: string | null,
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;
    const item = job.items.find((it) => it.itemId === itemId);
    if (!item || item.status !== 'disambiguation_needed') return null;

    const nowIso = new Date().toISOString();
    if (!candidateId) {
      item.status = 'skipped';
      item.candidates = undefined;
      item.updatedAt = nowIso;
    } else {
      const chosen = item.candidates?.find((c) => c.id === candidateId);
      if (!chosen) return null;
      item.title = chosen.title;
      item.authors = [...chosen.authors];
      item.year = chosen.year ?? item.year;
      item.journal = chosen.journal ?? item.journal;
      item.doi = chosen.doi ?? item.doi;
      item.pmid = chosen.pmid ?? item.pmid;
      item.pmcid = chosen.pmcid ?? item.pmcid;
      item.arxivId = chosen.arxivId ?? item.arxivId;
      item.landingUrl = chosen.landingUrl ?? item.landingUrl;
      item.candidates = undefined;
      item.status = 'queued';
      item.updatedAt = nowIso;
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor) {
      void this.processJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Explicitly skip items waiting on institutional login (`login_needed` -> `skipped`)
   * without touching `rate_limited`, `disambiguation_needed`, or other lanes.
   */
  async skipLoginNeededItems(
    jobId: string,
    options?: { publisher?: string },
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const targetPublisher = options?.publisher
      ? normalizePublisherKey(options.publisher)
      : undefined;
    const nowIso = new Date().toISOString();

    for (const item of job.items) {
      if (item.status !== 'login_needed') continue;
      const publisherMatches = !targetPublisher || item.publisher === targetPublisher;
      if (!publisherMatches) continue;
      item.status = 'skipped';
      item.failureCode = undefined;
      item.failureMessage = undefined;
      item.updatedAt = nowIso;
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor && job.items.some((it) => it.status === 'queued')) {
      await this.processJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Resume items waiting on school login (after login window finishes) or
   * rate-limit cooldown, or explicitly skip login-needed items (`skipLoginNeeded: true`).
   */
  async resumeJob(
    jobId: string,
    options?: {
      publisher?: string;
      includeLoginNeeded?: boolean;
      includeRateLimited?: boolean;
      skipLoginNeeded?: boolean;
    },
  ): Promise<{ job: LiteratureJobRecord; counts: LiteratureJobCounts } | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled') return null;

    const targetPublisher = options?.publisher
      ? normalizePublisherKey(options.publisher)
      : undefined;
    const skipLogin = options?.skipLoginNeeded === true;
    const includeLogin = skipLogin ? false : (options?.includeLoginNeeded ?? true);
    const includeRateLimited = skipLogin
      ? (options?.includeRateLimited ?? false)
      : (options?.includeRateLimited ?? true);
    const nowIso = new Date().toISOString();

    for (const item of job.items) {
      const publisherMatches = !targetPublisher || item.publisher === targetPublisher;
      if (!publisherMatches) continue;

      if (skipLogin && item.status === 'login_needed') {
        item.status = 'skipped';
        item.failureCode = undefined;
        item.failureMessage = undefined;
        item.updatedAt = nowIso;
      } else if (includeLogin && item.status === 'login_needed') {
        item.status = 'queued';
        item.failureCode = undefined;
        item.failureMessage = undefined;
        item.updatedAt = nowIso;
      } else if (includeRateLimited && item.status === 'rate_limited') {
        const pubState = item.publisher
          ? this.rateLimiter.getPublisherState(item.publisher)
          : null;
        if (!pubState?.paused) {
          item.status = 'queued';
          item.failureCode = undefined;
          item.failureMessage = undefined;
          item.retryAfterIso = undefined;
          item.updatedAt = nowIso;
        }
      }
    }

    job.updatedAt = nowIso;
    job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
    this.emitUpdate(job);

    if (!job.requiresConfirmation && this.executor && job.items.some((it) => it.status === 'queued')) {
      await this.processJob(jobId);
    }
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Notify all active jobs that an institutional login succeeded for a publisher
   * (or any publisher) so waiting items automatically continue.
   */
  async notifyInstitutionLoginReady(publisher?: string): Promise<string[]> {
    const resumedJobIds: string[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === 'cancelled') continue;
      const hasWaitingLogin = job.items.some((it) => it.status === 'login_needed');
      if (!hasWaitingLogin) continue;
      await this.resumeJob(job.jobId, {
        publisher,
        includeLoginNeeded: true,
        includeRateLimited: false,
      });
      resumedJobIds.push(job.jobId);
    }
    return resumedJobIds;
  }

  cancelJob(jobId: string): { job: LiteratureJobRecord; counts: LiteratureJobCounts } | null {
    const job = this.jobs.get(jobId);
    if (!job) return null;
    const nowIso = new Date().toISOString();
    job.status = 'cancelled';
    job.updatedAt = nowIso;
    for (const item of job.items) {
      if (
        item.status === 'queued' ||
        item.status === 'downloading' ||
        item.status === 'disambiguation_needed' ||
        item.status === 'login_needed' ||
        item.status === 'rate_limited'
      ) {
        item.status = 'skipped';
        item.updatedAt = nowIso;
      }
    }
    this.emitUpdate(job);
    return {
      job: this.cloneJob(job),
      counts: summarizeLiteratureJobCounts(job.items),
    };
  }

  /**
   * Process all currently `queued` items for a job.
   * Already-cached papers in `papers/index.json` are reused immediately without
   * calling the executor (zero duplicate downloads on restart/retry!).
   */
  async processJob(jobId: string): Promise<LiteratureJobRecord | null> {
    const job = this.jobs.get(jobId);
    if (!job || job.status === 'cancelled' || job.requiresConfirmation || !this.executor) {
      return job ? this.cloneJob(job) : null;
    }
    if (this.runningJobs.has(jobId)) {
      return this.runningJobs.get(jobId)!;
    }

    const isCancelled = (): boolean => job.status === 'cancelled';

    const runPromise = (async (): Promise<LiteratureJobRecord | null> => {
      try {
        while (!isCancelled()) {
          const nextItem = job.items.find((it) => it.status === 'queued');
          if (!nextItem) break;

          // 1. Local cache hit check (guarantees restart/resume never re-downloads completed papers)
          const cached = await this.ledger.findCachedEntry(job.papersDir, {
            doi: nextItem.doi,
            pmid: nextItem.pmid,
            pmcid: nextItem.pmcid,
            arxivId: nextItem.arxivId,
          });
          if (isCancelled()) break;
          if (cached) {
            nextItem.status = 'completed';
            nextItem.reusedCache = true;
            nextItem.localPdfPath = cached.localPdfPath || undefined;
            nextItem.localMdPath = cached.localMdPath || undefined;
            nextItem.bibKey = cached.bibKey;
            nextItem.verificationStatus = cached.verificationStatus ?? 'verified';
            nextItem.updatedAt = new Date().toISOString();
            job.updatedAt = nextItem.updatedAt;
            job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
            this.emitUpdate(job);
            continue;
          }

          // 2. Global publisher rate-limit check when publisher is known
          if (nextItem.publisher) {
            const slot = this.rateLimiter.acquireSlot(nextItem.publisher);
            if (!slot.allowed) {
              const display = getLiteratureFailureDisplay('publisher_rate_limited', {
                retryAfterIso: slot.resumeAtIso ?? undefined,
              });
              nextItem.status = 'rate_limited';
              nextItem.failureCode = display.code;
              nextItem.failureMessage = display.message;
              nextItem.retryAfterIso = slot.resumeAtIso ?? undefined;
              nextItem.updatedAt = new Date().toISOString();
              job.updatedAt = nextItem.updatedAt;
              job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
              this.emitUpdate(job);
              continue;
            }
          }

          // 3. Execute download/verification
          nextItem.status = 'downloading';
          nextItem.updatedAt = new Date().toISOString();
          job.updatedAt = nextItem.updatedAt;
          this.emitUpdate(job);

          try {
            const outcome = await this.executor!(this.cloneJob(job), { ...nextItem });
            if (isCancelled()) break;

            const ts = new Date().toISOString();
            if (outcome.publisher) {
              nextItem.publisher = normalizePublisherKey(outcome.publisher);
            }
            if (outcome.doi) nextItem.doi = outcome.doi;
            if (outcome.pmid) nextItem.pmid = outcome.pmid;
            if (outcome.pmcid) nextItem.pmcid = outcome.pmcid;
            if (outcome.arxivId) nextItem.arxivId = outcome.arxivId;
            if (outcome.title) nextItem.title = outcome.title;
            if (outcome.authors && outcome.authors.length > 0) {
              nextItem.authors = [...outcome.authors];
            }
            if (outcome.year !== undefined) nextItem.year = outcome.year;
            if (outcome.journal) nextItem.journal = outcome.journal;
            if (outcome.landingUrl) nextItem.landingUrl = outcome.landingUrl;
            if (outcome.candidates) {
              nextItem.candidates = outcome.candidates.map((c) => ({ ...c, authors: [...c.authors] }));
            }
            nextItem.status = outcome.status;
            nextItem.localPdfPath = outcome.localPdfPath;
            nextItem.localMdPath = outcome.localMdPath;
            nextItem.quarantinePath = outcome.quarantinePath;
            nextItem.bibKey = outcome.bibKey;
            nextItem.verificationStatus = outcome.verificationStatus;
            nextItem.failureCode = outcome.failureCode;
            nextItem.failureMessage =
              outcome.failureMessage ??
              (outcome.failureCode
                ? getLiteratureFailureDisplay(outcome.failureCode, {
                    retryAfterIso: outcome.retryAfterIso,
                  }).message
                : undefined);
            nextItem.retryAfterIso = outcome.retryAfterIso;
            nextItem.updatedAt = ts;
          } catch (error) {
            const ts = new Date().toISOString();
            const rawMessage =
              error instanceof Error && error.message
                ? error.message
                : getLiteratureFailureDisplay('network_offline').message;
            let scrubbedMessage: string;
            try {
              const secrets = collectLiteratureSecrets(readLiteratureConfigInternal(this.userDir).config);
              scrubbedMessage = scrubSecretsFromText(rawMessage, secrets);
            } catch {
              scrubbedMessage = scrubSecretsFromText(rawMessage);
            }
            nextItem.status = 'failed';
            nextItem.failureCode = 'network_offline';
            nextItem.failureMessage = scrubbedMessage;
            nextItem.updatedAt = ts;
          }

          job.updatedAt = nextItem.updatedAt;
          job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
          this.emitUpdate(job);
        }

        if (!isCancelled()) {
          job.status = computeJobStatus(job.items, false, job.requiresConfirmation);
          job.updatedAt = new Date().toISOString();
          this.emitUpdate(job);
        }
        return this.cloneJob(job);
      } finally {
        this.runningJobs.delete(jobId);
      }
    })();

    this.runningJobs.set(jobId, runPromise);
    return runPromise;
  }
}

let sharedJobQueue: LiteratureJobQueueService | null = null;

export function getGlobalLiteratureJobQueue(options?: {
  onBroadcast?: LiteratureJobBroadcast;
  userDir?: string;
  ledger?: LiteratureLedgerService;
  rateLimiter?: GlobalLiteratureRateLimiter;
  fetchImpl?: typeof fetch;
  executor?: LiteratureItemExecutor;
}): LiteratureJobQueueService {
  if (!sharedJobQueue) {
    const ledger = options?.ledger ?? getGlobalLiteratureLedger();
    const rateLimiter = options?.rateLimiter ?? getGlobalLiteratureRateLimiter();
    const executor =
      options?.executor ??
      createProductionLiteratureItemExecutor({
        userDir: options?.userDir,
        ledger,
        rateLimiter,
        fetchImpl: options?.fetchImpl,
      });
    sharedJobQueue = new LiteratureJobQueueService({
      userDir: options?.userDir,
      ledger,
      rateLimiter,
      executor,
      onBroadcast: options?.onBroadcast,
    });
  } else if (options?.onBroadcast) {
    sharedJobQueue.setOnBroadcast(options.onBroadcast);
  }
  return sharedJobQueue;
}
