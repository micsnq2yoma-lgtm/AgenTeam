import { apiGetJson, apiPostJson } from '@/api/apiFetch';
import type {
  LiteratureJobCounts,
  LiteratureJobKind,
  LiteratureJobRecord,
  LiteratureLedgerIndex,
} from '../../shared/literatureV2';

export interface LiteratureLedgerResponse {
  success: boolean;
  index: LiteratureLedgerIndex;
  recoveredFromCorrupt?: boolean;
  error?: string;
}

export interface LiteratureJobSnapshot {
  job: LiteratureJobRecord;
  counts: LiteratureJobCounts;
}

export interface LiteratureJobsListResponse {
  success: boolean;
  jobs: LiteratureJobSnapshot[];
  error?: string;
}

export interface LiteratureJobActionResponse {
  success: boolean;
  job?: LiteratureJobRecord;
  counts?: LiteratureJobCounts;
  error?: string;
}

export interface LiteratureResumeJobOptions {
  publisher?: string;
  includeLoginNeeded?: boolean;
  includeRateLimited?: boolean;
}

export async function fetchLiteratureLedger(
  workspaceDir: string,
): Promise<LiteratureLedgerResponse> {
  const qs = new URLSearchParams({ workspace: workspaceDir });
  return apiGetJson<LiteratureLedgerResponse>(`/api/plugins/literature/ledger?${qs.toString()}`);
}

export async function fetchLiteratureJobs(): Promise<LiteratureJobsListResponse> {
  return apiGetJson<LiteratureJobsListResponse>('/api/plugins/literature/jobs');
}

export async function createLiteratureJob(input: {
  kind: LiteratureJobKind;
  origin: 'user_specified' | 'agent_selected';
  workspaceDir: string;
  sessionId?: string;
  items: Array<{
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
  }>;
}): Promise<LiteratureJobActionResponse> {
  return apiPostJson<LiteratureJobActionResponse>('/api/plugins/literature/jobs', input);
}

export async function confirmLiteratureJob(
  jobId: string,
  selectedItemIds: string[] = [],
): Promise<LiteratureJobActionResponse> {
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/confirm`,
    { selectedItemIds: Array.isArray(selectedItemIds) ? selectedItemIds : [] },
  );
}

export async function resolveLiteratureDisambiguation(
  jobId: string,
  itemId: string,
  candidateId: string | 'none' | null,
): Promise<LiteratureJobActionResponse> {
  const trimmed = typeof candidateId === 'string' ? candidateId.trim() : '';
  const normalizedCandidateId = !trimmed || trimmed === 'none' ? null : trimmed;
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/disambiguate`,
    { itemId, candidateId: normalizedCandidateId },
  );
}

export async function resumeLiteratureJobLogin(
  jobId: string,
  options?: LiteratureResumeJobOptions,
): Promise<LiteratureJobActionResponse> {
  const body: LiteratureResumeJobOptions = {
    ...(options?.publisher ? { publisher: options.publisher } : {}),
    includeLoginNeeded: options?.includeLoginNeeded ?? true,
    ...(options?.includeRateLimited !== undefined
      ? { includeRateLimited: options.includeRateLimited }
      : {}),
  };
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/resume`,
    body,
  );
}

export async function cancelLiteratureJob(
  jobId: string,
): Promise<LiteratureJobActionResponse> {
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/cancel`,
    {},
  );
}

export function skipLiteratureJobLogin(jobId: string) {
  return apiPostJson<LiteratureJobActionResponse>(
    `/api/plugins/literature/jobs/${encodeURIComponent(jobId)}/skip-login`,
    {},
  );
}
