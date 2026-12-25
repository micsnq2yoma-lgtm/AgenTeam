/**
 * Shared contracts for Literature v2.0 (ISS-042 Wave 1):
 * - 6 exact failure reason codes & user-facing labels (A9 / §3.7)
 * - PDF content verification tri-state (A10 / §3.7)
 * - Default search sources & fulltext retrieval pipeline order (A14 / §3.6)
 * - Sidecar unified task queue, ledger, rate-limiter, and proxy contracts
 * - v1/v2 CLI exit code compatibility (§3.5)
 */

import {
  isValidLiteratureContactEmail,
  type LiteratureConfig,
  type LiteratureDiscipline,
} from './literatureConfig';

export const LITERATURE_EXIT_CODES = {
  OK: 0,
  NOT_FOUND: 2,
  AUTH_OR_LOGIN_REQUIRED: 3,
  INVALID_INPUT: 4,
  RATE_LIMITED_OR_NETWORK: 5,
} as const;

export type LiteratureExitCode =
  (typeof LITERATURE_EXIT_CODES)[keyof typeof LITERATURE_EXIT_CODES];

/**
 * Six mutually exclusive failure classifications (Advisory §3.7 / A9).
 * Offline must never be reported as paywall; not-logged-in must never be
 * reported as unsubscribed.
 */
export type LiteratureFailureCode =
  | 'network_offline'
  | 'institution_login_needed'
  | 'institution_not_subscribed'
  | 'publisher_rate_limited'
  | 'content_mismatch'
  | 'no_legal_free_fulltext';

export interface LiteratureFailureDisplay {
  code: LiteratureFailureCode;
  message: string;
  retryAfterIso?: string;
  suggestedActions: readonly ('retry' | 'login_institution' | 'open_original' | 'view_file')[];
}

export function getLiteratureFailureDisplay(
  code: LiteratureFailureCode,
  options?: { retryAfterIso?: string },
): LiteratureFailureDisplay {
  switch (code) {
    case 'network_offline':
      return {
        code,
        message: '网络没连上',
        suggestedActions: ['retry'],
      };
    case 'institution_login_needed':
      return {
        code,
        message: '需要登录学校',
        suggestedActions: ['login_institution'],
      };
    case 'institution_not_subscribed':
      return {
        code,
        message: '学校没有订阅这篇',
        suggestedActions: ['open_original'],
      };
    case 'publisher_rate_limited':
      return {
        code,
        message: options?.retryAfterIso
          ? `出版商暂时限制了下载，预计 ${options.retryAfterIso} 后自动继续`
          : '出版商暂时限制了下载，请稍后自动继续',
        ...(options?.retryAfterIso ? { retryAfterIso: options.retryAfterIso } : {}),
        suggestedActions: ['retry'],
      };
    case 'content_mismatch':
      return {
        code,
        message: '下到的不是这一篇',
        suggestedActions: ['view_file', 'retry'],
      };
    case 'no_legal_free_fulltext':
      return {
        code,
        message: '没有找到合法的免费全文',
        suggestedActions: ['login_institution', 'open_original'],
      };
  }
}

/**
 * Tri-state PDF content consistency verdict (Advisory §3.7 / A10).
 * - `verified`: DOI or title matched — archived normally.
 * - `unconfirmed`: Scanned/unextractable PDF without conflicting DOI — archived with "请核对".
 * - `mismatch`: Conflicting DOI or unrelated paper — quarantined, NEVER archived to ledger.
 */
export type LiteratureVerificationState = 'verified' | 'unconfirmed' | 'mismatch';

/**
 * Default zero-config search sources (Advisory A14 / §3.6 / N3).
 * OpenAlex theme search is deliberately excluded unless the user provides a
 * free OpenAlex API key; OpenAlex single-DOI lookup remains free without key.
 */
export const LITERATURE_DEFAULT_SEARCH_SOURCES = [
  'crossref',
  'pubmed',
  'europepmc',
  'arxiv',
] as const;

export type LiteratureSearchSourceId =
  | (typeof LITERATURE_DEFAULT_SEARCH_SOURCES)[number]
  | 'openalex';

export const LITERATURE_FULLTEXT_PIPELINE_ORDER = [
  'local_cache',
  'pmc_jats',
  'open_access',
  'publisher_tdm',
  'institution_access',
] as const;

export type LiteratureFulltextStage =
  (typeof LITERATURE_FULLTEXT_PIPELINE_ORDER)[number];

export interface LiteratureEffectiveSourcesPlan {
  discipline: LiteratureDiscipline;
  searchSources: LiteratureSearchSourceId[];
  openAlexDoiLookupEnabled: true;
  openAlexSearchEnabled: boolean;
  unpaywallEnabled: boolean;
  fulltextPipelineOrder: readonly LiteratureFulltextStage[];
  tdmConfigured: {
    elsevier: boolean;
    wiley: boolean;
    springer: boolean;
  };
}

export function resolveLiteratureSourcesPlan(
  config: LiteratureConfig,
  discipline?: LiteratureDiscipline,
): LiteratureEffectiveSourcesPlan {
  const effectiveDiscipline = discipline ?? config.defaultDiscipline ?? 'all';
  const searchSources: LiteratureSearchSourceId[] = [];
  if (effectiveDiscipline === 'medicine') {
    searchSources.push('pubmed', 'europepmc', 'crossref');
  } else if (effectiveDiscipline === 'cs') {
    searchSources.push('arxiv', 'crossref');
  } else if (effectiveDiscipline === 'general') {
    searchSources.push('crossref', 'europepmc', 'pubmed', 'arxiv');
  } else {
    searchSources.push(...LITERATURE_DEFAULT_SEARCH_SOURCES);
  }

  const openAlexSearchEnabled = Boolean(config.openAlexApiKey?.trim());
  if (openAlexSearchEnabled && !searchSources.includes('openalex')) {
    searchSources.push('openalex');
  }

  return {
    discipline: effectiveDiscipline,
    searchSources,
    openAlexDoiLookupEnabled: true,
    openAlexSearchEnabled,
    unpaywallEnabled: isValidLiteratureContactEmail(config.email),
    fulltextPipelineOrder: LITERATURE_FULLTEXT_PIPELINE_ORDER,
    tdmConfigured: {
      elsevier: Boolean(config.tdm?.elsevierApiKey?.trim()),
      wiley: Boolean(config.tdm?.wileyTdmToken?.trim()),
      springer: Boolean(config.tdm?.springerApiKey?.trim()),
    },
  };
}

// ─── Ledger Entry (v1 backward compatible + v2 additive metadata) ───

export interface LiteratureLedgerEntry {
  bibKey: string;
  title: string;
  year: number | string | null;
  journal: string;
  authors: string[];
  doi: string;
  pmid: string;
  pmcid: string;
  arxivId: string;
  sha256: string;
  localPdfPath: string;
  localMdPath: string;
  localSourcePath: string;
  sourceTier: string;
  sourceName: string;
  landingUrl: string;
  bibtex: string;
  updatedAt: string;
  /** v2 additive fields */
  verificationStatus?: Exclude<LiteratureVerificationState, 'mismatch'>;
  fulltextOrigin?: 'pmc_jats' | 'pdf_converted' | 'pdf_only';
  abstractOnly?: boolean;
}

export interface LiteratureLedgerIndex {
  version: number;
  updatedAt: string;
  entries: LiteratureLedgerEntry[];
}

// ─── Rate-Limit Snapshot ───

export const DEFAULT_PUBLISHER_HOURLY_LIMIT = 30;
export const MAX_PUBLISHER_HOURLY_LIMIT = 50;
export const PUBLISHER_COOLDOWN_MS = 30 * 60 * 1000;

export interface LiteraturePublisherRateLimitState {
  publisher: string;
  usedInWindow: number;
  hourlyLimit: number;
  paused: boolean;
  resumeAtMs: number | null;
  resumeAtIso: string | null;
}

// ─── Sidecar Unified Literature Task Queue ───

export type LiteratureJobKind = 'single' | 'batch' | 'search';

export type LiteratureItemStatus =
  | 'queued'
  | 'downloading'
  | 'disambiguation_needed'
  | 'login_needed'
  | 'rate_limited'
  | 'completed'
  | 'failed'
  | 'skipped';

export interface LiteratureDisambiguationCandidate {
  id: string;
  title: string;
  authors: string[];
  year?: number | string | null;
  journal?: string;
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  landingUrl?: string;
}

export interface LiteratureJobItem {
  itemId: string;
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
  status: LiteratureItemStatus;
  candidates?: LiteratureDisambiguationCandidate[];
  verificationStatus?: LiteratureVerificationState;
  failureCode?: LiteratureFailureCode;
  failureMessage?: string;
  retryAfterIso?: string;
  localPdfPath?: string;
  localMdPath?: string;
  quarantinePath?: string;
  bibKey?: string;
  reusedCache?: boolean;
  updatedAt: string;
}

export type LiteratureJobStatus =
  | 'running'
  | 'waiting_user'
  | 'completed'
  | 'cancelled';

export interface LiteratureJobRecord {
  jobId: string;
  kind: LiteratureJobKind;
  origin: 'user_specified' | 'agent_selected';
  workspaceDir: string;
  papersDir: string;
  sessionId?: string;
  status: LiteratureJobStatus;
  requiresConfirmation: boolean;
  createdAt: string;
  updatedAt: string;
  items: LiteratureJobItem[];
}

export interface LiteratureJobCounts {
  total: number;
  completed: number;
  downloading: number;
  queued: number;
  disambiguationNeeded: number;
  loginNeeded: number;
  rateLimited: number;
  failed: number;
  skipped: number;
}

export function summarizeLiteratureJobCounts(
  items: readonly LiteratureJobItem[],
): LiteratureJobCounts {
  const counts: LiteratureJobCounts = {
    total: items.length,
    completed: 0,
    downloading: 0,
    queued: 0,
    disambiguationNeeded: 0,
    loginNeeded: 0,
    rateLimited: 0,
    failed: 0,
    skipped: 0,
  };
  for (const item of items) {
    switch (item.status) {
      case 'completed': counts.completed += 1; break;
      case 'downloading': counts.downloading += 1; break;
      case 'queued': counts.queued += 1; break;
      case 'disambiguation_needed': counts.disambiguationNeeded += 1; break;
      case 'login_needed': counts.loginNeeded += 1; break;
      case 'rate_limited': counts.rateLimited += 1; break;
      case 'failed': counts.failed += 1; break;
      case 'skipped': counts.skipped += 1; break;
    }
  }
  return counts;
}

/**
 * Advisory §3.2 / N1 trigger gate:
 * Decision depends on WHO specified the papers, not count.
 * - User-specified DOI/link/list → starts immediately (rate-limited).
 * - Agent-selected <= 3 → starts immediately.
 * - Agent-selected > 3 → requires candidate confirmation first.
 */
export function requiresAgentCandidateConfirmation(
  origin: 'user_specified' | 'agent_selected',
  itemCount: number,
): boolean {
  if (origin === 'user_specified') return false;
  return itemCount > 3;
}

/**
 * Returns true if a file path belongs to internal literature bookkeeping or
 * quarantine storage that must stay hidden from user-facing file/library views.
 */
export function isHiddenLiteratureInternalPath(filePath: string | undefined | null): boolean {
  if (!filePath) return false;
  return /(?:^|[\\/])(?:_quarantine|jobs\.json|index\.json|library\.json)(?:[\\/]|$)/i.test(
    filePath,
  );
}
