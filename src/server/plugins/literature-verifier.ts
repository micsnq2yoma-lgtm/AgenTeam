/**
 * Literature PDF verification, content consistency tri-state, and 6-category
 * failure classifier (ISS-042 A9 + A10 + §3.7).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  getLiteratureFailureDisplay,
  type LiteratureFailureCode,
  type LiteratureFailureDisplay,
  type LiteratureVerificationState,
} from '../../shared/literatureV2';

export const MIN_PDF_BYTES = 8_192;

const PDF_MAGIC_RE = /%PDF-[12]\./;
const HTML_CONTENT_TYPE_RE = /(?:text\/html|application\/xhtml\+xml)/i;
const DOI_EXTRACT_RE = /\b(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)\b/g;

const PREVIEW_ONLY_PATTERNS: readonly RegExp[] = [
  /first[\s-]+page[\s-]+preview/i,
  /preview[\s-]+only/i,
  /purchase\s+(?:the\s+)?full[\s-]+text/i,
  /buy\s+(?:this\s+)?article/i,
  /access\s+full\s+article/i,
  /sample\s+pages?\s+only/i,
  /this\s+is\s+a\s+preview\s+of\s+subscription\s+content/i,
];

const TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'over', 'under',
  'between', 'among', 'after', 'before', 'about', 'using', 'based', 'study',
  'analysis', 'review', 'effect', 'effects', 'clinical', 'trial', 'paper',
  'article', 'journal', 'volume', 'issue',
]);

export interface ExpectedPaperIdentity {
  doi?: string;
  title?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
}

export interface PdfBinaryVerdict {
  valid: boolean;
  code?:
    | 'HTTP_NON_200'
    | 'HTML_CONTENT_TYPE'
    | 'INVALID_BUFFER'
    | 'HTML_PAYWALL_OR_LOGIN_WALL'
    | 'MISSING_PDF_MAGIC'
    | 'PDF_TOO_SMALL'
    | 'MISSING_PDF_EOF';
  reason?: string;
  sizeBytes?: number;
  sha256?: string;
}

export interface PdfVerificationResult {
  binaryValid: boolean;
  /** True only when binary is valid, not preview-only, and NOT `mismatch`. */
  archivable: boolean;
  verificationState?: LiteratureVerificationState;
  previewOnly?: boolean;
  failureCode?: LiteratureFailureCode;
  failureDisplay?: LiteratureFailureDisplay;
  reason: string;
  sizeBytes?: number;
  sha256?: string;
  detectedDois?: string[];
  titleOverlap?: number;
  estimatedPageCount?: number;
  quarantinePath?: string;
}

export function normalizeDoiForCompare(raw: string | undefined | null): string {
  if (!raw) return '';
  let value = raw.trim();
  value = value.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  value = value.replace(/^doi:\s*/i, '');
  value = value.replace(/[.,;)\]]+$/, '');
  return value.trim().toLowerCase();
}

export function validatePdfBinaryBuffer(
  buffer: Buffer,
  options?: { status?: number; contentType?: string },
): PdfBinaryVerdict {
  const status = options?.status ?? 200;
  const contentType = options?.contentType ?? '';

  if (status !== 200 && status !== 206) {
    return { valid: false, code: 'HTTP_NON_200', reason: `Unexpected HTTP status ${status}` };
  }
  if (HTML_CONTENT_TYPE_RE.test(contentType)) {
    return {
      valid: false,
      code: 'HTML_CONTENT_TYPE',
      reason: `HTML response received instead of PDF (${contentType})`,
    };
  }
  if (!Buffer.isBuffer(buffer)) {
    return { valid: false, code: 'INVALID_BUFFER', reason: 'Payload is not a binary buffer' };
  }
  const head16 = buffer.subarray(0, Math.min(16, buffer.length)).toString('latin1');
  if (!PDF_MAGIC_RE.test(head16)) {
    const preview = buffer.subarray(0, Math.min(256, buffer.length)).toString('utf8');
    const looksHtml = /<!doctype\s+html|<html[\s>]|<head[\s>]/i.test(preview);
    return {
      valid: false,
      code: looksHtml ? 'HTML_PAYWALL_OR_LOGIN_WALL' : 'MISSING_PDF_MAGIC',
      reason: looksHtml
        ? 'Response payload is an HTML page rather than a PDF'
        : 'First 16 bytes do not contain %PDF-1. or %PDF-2. header',
    };
  }
  if (buffer.length < MIN_PDF_BYTES) {
    return {
      valid: false,
      code: 'PDF_TOO_SMALL',
      reason: `PDF size ${buffer.length} bytes is below minimum ${MIN_PDF_BYTES} bytes`,
    };
  }
  const tailStart = Math.max(0, buffer.length - 2048);
  const tail = buffer.subarray(tailStart).toString('latin1');
  if (!tail.includes('%%EOF')) {
    return {
      valid: false,
      code: 'MISSING_PDF_EOF',
      reason: 'Last 2048 bytes do not contain %%EOF marker (truncated PDF)',
    };
  }
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  return { valid: true, sizeBytes: buffer.length, sha256 };
}

/**
 * Estimate page count from raw PDF object headers (`/Type /Page` excluding `/Pages`).
 */
export function estimatePdfPageCount(buffer: Buffer): number {
  const sample = buffer.toString('latin1');
  const matches = sample.match(/\/Type\s*\/Page\b(?!s)/g);
  return matches ? matches.length : 0;
}

/**
 * Extract readable ASCII/UTF-8 text snippets from PDF metadata and uncompressed
 * literal text operators (`(...) Tj` / `TJ` / `/Title (...)` / XMP).
 * Callers that already ran an external PDF text extractor can pass `extractedText`.
 */
export function extractTextFromPdfBuffer(buffer: Buffer): string {
  const raw = buffer.toString('latin1');
  const chunks: string[] = [];

  // 1. Metadata fields like /Title (...), /Subject (...), /Keywords (...)
  const metaRe = /\/(?:Title|Subject|Keywords|Author)\s*\(([^()]{2,500})\)/g;
  for (const m of raw.matchAll(metaRe)) {
    if (m[1]) chunks.push(m[1]);
  }

  // 2. XMP / XML embedded DOI & dc:title tags
  const xmpTitleRe = /<(?:dc:title|prism:doi|pdfx:doi)[^>]*>([\s\S]{2,500}?)<\/(?:dc:title|prism:doi|pdfx:doi)>/gi;
  for (const m of raw.matchAll(xmpTitleRe)) {
    if (m[1]) chunks.push(m[1].replace(/<[^>]+>/g, ' '));
  }

  // 3. Uncompressed PDF text operators (...) Tj
  const tjRe = /\(([^()\\]{3,300})\)\s*Tj/g;
  let tjCount = 0;
  for (const m of raw.matchAll(tjRe)) {
    if (m[1]) chunks.push(m[1]);
    tjCount += 1;
    if (tjCount > 400) break;
  }

  // 4. Direct DOI literals anywhere in header / metadata / uncompressed text
  const rawDois = raw.match(DOI_EXTRACT_RE);
  if (rawDois) {
    chunks.push(rawDois.slice(0, 12).join(' '));
  }

  return chunks
    .join(' ')
    .replace(/\\[nrt]/g, ' ')
    .replace(/[^\x20-\x7E\u4E00-\u9FFF]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractDoisFromText(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(DOI_EXTRACT_RE)) {
    const cleaned = normalizeDoiForCompare(match[1]);
    if (cleaned) found.add(cleaned);
  }
  return [...found];
}

function tokenizeTitle(title: string): string[] {
  const normalized = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const latin = normalized
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !TITLE_STOPWORDS.has(w));
  const cjkChars = normalized.match(/[\u4E00-\u9FFF]{2,}/g) ?? [];
  const cjkBigrams: string[] = [];
  for (const seg of cjkChars) {
    for (let i = 0; i < seg.length - 1; i += 1) {
      cjkBigrams.push(seg.slice(i, i + 2));
    }
  }
  return [...new Set([...latin, ...cjkBigrams])];
}

export function computeTitleOverlap(expectedTitle: string, candidateText: string): number {
  const expectedTokens = tokenizeTitle(expectedTitle);
  if (expectedTokens.length === 0) return 0;
  const hayLower = candidateText.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let matched = 0;
  for (const token of expectedTokens) {
    if (hayLower.includes(token)) {
      matched += 1;
    }
  }
  return matched / expectedTokens.length;
}

export function isFirstPagePreviewPdf(
  text: string,
  estimatedPageCount: number,
): boolean {
  const hasPreviewMarker = PREVIEW_ONLY_PATTERNS.some((re) => re.test(text));
  if (hasPreviewMarker && (estimatedPageCount <= 1 || text.length < 2_500)) {
    return true;
  }
  return false;
}

/**
 * Full Wave 1 PDF verification pipeline (Advisory A10 + §3.7):
 * 1. Binary PDF validation (magic, non-HTML, >= 8KB, %%EOF, SHA-256).
 * 2. Reject first-page-preview PDFs as `no_legal_free_fulltext`.
 * 3. Enforce DOI or title consistency → `verified` / `unconfirmed` / `mismatch`.
 * 4. On `mismatch`, NEVER archive into ledger (`archivable: false`); optionally
 *    persist into `<papersDir>/_quarantine/` so the user can inspect and decide.
 */
export function verifyPdfContent(
  buffer: Buffer,
  expected: ExpectedPaperIdentity,
  options?: {
    status?: number;
    contentType?: string;
    extractedText?: string;
    pageCount?: number;
    quarantineDir?: string;
    quarantineFileName?: string;
  },
): PdfVerificationResult {
  const binary = validatePdfBinaryBuffer(buffer, {
    status: options?.status,
    contentType: options?.contentType,
  });
  if (!binary.valid) {
    const failureCode: LiteratureFailureCode =
      binary.code === 'HTML_CONTENT_TYPE' || binary.code === 'HTML_PAYWALL_OR_LOGIN_WALL'
        ? 'no_legal_free_fulltext'
        : 'no_legal_free_fulltext';
    return {
      binaryValid: false,
      archivable: false,
      failureCode,
      failureDisplay: getLiteratureFailureDisplay(failureCode),
      reason: binary.reason || 'Invalid PDF payload',
    };
  }

  const combinedText = [
    options?.extractedText?.trim() ?? '',
    extractTextFromPdfBuffer(buffer),
  ]
    .filter(Boolean)
    .join(' ')
    .trim();

  const estimatedPageCount = options?.pageCount ?? estimatePdfPageCount(buffer);

  // First-page preview check: treat as not having fulltext.
  if (isFirstPagePreviewPdf(combinedText, estimatedPageCount)) {
    return {
      binaryValid: true,
      archivable: false,
      previewOnly: true,
      failureCode: 'no_legal_free_fulltext',
      failureDisplay: getLiteratureFailureDisplay('no_legal_free_fulltext'),
      reason: 'PDF appears to be a first-page preview only without full article text',
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      estimatedPageCount,
    };
  }

  const expectedDoi = normalizeDoiForCompare(expected.doi);
  const detectedDois = extractDoisFromText(combinedText);
  const titleOverlap = expected.title
    ? computeTitleOverlap(expected.title, combinedText)
    : undefined;

  // 1. Exact DOI match -> verified
  if (expectedDoi && detectedDois.includes(expectedDoi)) {
    return {
      binaryValid: true,
      archivable: true,
      verificationState: 'verified',
      reason: `Matched expected DOI ${expectedDoi}`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      titleOverlap,
      estimatedPageCount,
    };
  }

  // 2. Strong title match -> verified
  if (titleOverlap !== undefined && titleOverlap >= 0.6) {
    return {
      binaryValid: true,
      archivable: true,
      verificationState: 'verified',
      reason: `Matched expected title (overlap=${Math.round(titleOverlap * 100)}%)`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      titleOverlap,
      estimatedPageCount,
    };
  }

  // 3. Conflicting DOI (another paper's DOI found, expected DOI absent, title doesn't match) -> mismatch
  const hasConflictingDoi =
    Boolean(expectedDoi) &&
    detectedDois.length > 0 &&
    !detectedDois.includes(expectedDoi) &&
    (titleOverlap === undefined || titleOverlap < 0.45);

  // 4. Readable text clearly belonging to a different paper (long readable text, near-zero title overlap) -> mismatch
  const hasUnrelatedReadableText =
    Boolean(expected.title && tokenizeTitle(expected.title).length >= 3) &&
    combinedText.length >= 120 &&
    titleOverlap !== undefined &&
    titleOverlap < 0.2;

  if (hasConflictingDoi || hasUnrelatedReadableText) {
    let quarantinePath: string | undefined;
    if (options?.quarantineDir) {
      fs.mkdirSync(options.quarantineDir, { recursive: true });
      const safeName =
        (options.quarantineFileName || `${binary.sha256!.slice(0, 16)}.pdf`).replace(
          /[^A-Za-z0-9._-]/g,
          '_',
        );
      quarantinePath = path.join(options.quarantineDir, safeName);
      fs.writeFileSync(quarantinePath, buffer);
    }
    return {
      binaryValid: true,
      archivable: false,
      verificationState: 'mismatch',
      failureCode: 'content_mismatch',
      failureDisplay: getLiteratureFailureDisplay('content_mismatch'),
      reason: hasConflictingDoi
        ? `Conflicting DOI detected (${detectedDois[0]}) instead of expected ${expectedDoi}`
        : `Extracted PDF text does not match expected title (overlap=${Math.round((titleOverlap ?? 0) * 100)}%)`,
      sizeBytes: binary.sizeBytes,
      sha256: binary.sha256,
      detectedDois,
      titleOverlap,
      estimatedPageCount,
      ...(quarantinePath ? { quarantinePath } : {}),
    };
  }

  // 5. Scanned / image-only / compressed PDF where text cannot confirm or deny -> unconfirmed (archivable with notice)
  return {
    binaryValid: true,
    archivable: true,
    verificationState: 'unconfirmed',
    reason: 'PDF passed binary checks but text could not be confirmed (likely scanned PDF)',
    sizeBytes: binary.sizeBytes,
    sha256: binary.sha256,
    detectedDois,
    titleOverlap,
    estimatedPageCount,
  };
}

// ─── A9: 6-Category Exact Failure Classifier ───

export interface FailureClassificationInput {
  error?: unknown;
  httpStatus?: number;
  responseText?: string;
  retryAfterIso?: string;
  rateLimited?: boolean;
  contentMismatch?: boolean;
  /** True when the user has configured a school or attempted an institutional route. */
  institutionConfigured?: boolean;
  /** True when the user already has an active authenticated school session. */
  institutionLoggedIn?: boolean;
  /** True when an SSO / Shibboleth / CAS / EZproxy login redirect was observed. */
  loginWallDetected?: boolean;
  /** True when an authenticated publisher page explicitly says the school lacks subscription. */
  entitlementDenied?: boolean;
}

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'ABORT_ERR',
]);

const NETWORK_ERROR_MSG_RE =
  /(?:fetch failed|network\s*error|socket hang up|timed?\s*out|econnrefused|enotfound|enetunreach|eai_again|aborted)/i;

const ENTITLEMENT_DENIED_RE =
  /(?:not\s+subscribed|does\s+not\s+include\s+access|no\s+institutional\s+access|purchase\s+this\s+article|your\s+institution\s+does\s+not\s+have\s+access|无权访问|未订阅)/i;

const LOGIN_WALL_RE =
  /(?:shibboleth|idp\/profile|ezproxy|wayf|openathens|institutional\s+sign\s*in|sign\s*in\s+via\s+your\s+institution|校园网登录|机构登录)/i;

function isNetworkFailure(error: unknown, httpStatus?: number): boolean {
  if (httpStatus === 0) return true;
  if (!error) return false;
  if (typeof error === 'object') {
    const rec = error as { code?: unknown; cause?: { code?: unknown }; name?: unknown; message?: unknown };
    const code = typeof rec.code === 'string' ? rec.code : typeof rec.cause?.code === 'string' ? rec.cause.code : '';
    if (code && NETWORK_ERROR_CODES.has(code)) return true;
    if (rec.name === 'AbortError' || rec.name === 'TimeoutError') return true;
    if (typeof rec.message === 'string' && NETWORK_ERROR_MSG_RE.test(rec.message)) return true;
  }
  if (typeof error === 'string' && NETWORK_ERROR_MSG_RE.test(error)) return true;
  return false;
}

/**
 * Strictly distinguish all 6 user-facing failure categories (Advisory A9 / §3.7).
 * Offline errors NEVER collapse into paywall; unauthenticated institutional
 * access NEVER collapses into "school not subscribed".
 */
export function classifyLiteratureFailure(
  input: FailureClassificationInput,
): LiteratureFailureDisplay {
  // 1. Content mismatch (wrong paper downloaded)
  if (input.contentMismatch) {
    return getLiteratureFailureDisplay('content_mismatch');
  }

  // 2. Network offline / DNS / timeout (MUST precede paywall & login checks!)
  if (isNetworkFailure(input.error, input.httpStatus)) {
    return getLiteratureFailureDisplay('network_offline');
  }

  // 3. Publisher rate limit / HTTP 429
  if (input.rateLimited || input.httpStatus === 429) {
    return getLiteratureFailureDisplay('publisher_rate_limited', {
      retryAfterIso: input.retryAfterIso,
    });
  }

  const body = input.responseText ?? '';

  // 4. Institution logged in, but school does not subscribe
  if (
    input.entitlementDenied ||
    (input.institutionLoggedIn &&
      (input.httpStatus === 403 || ENTITLEMENT_DENIED_RE.test(body)))
  ) {
    return getLiteratureFailureDisplay('institution_not_subscribed');
  }

  // 5. School login required (explicit login wall OR school configured & not logged in yet)
  if (
    input.loginWallDetected ||
    LOGIN_WALL_RE.test(body) ||
    input.httpStatus === 401 ||
    (input.institutionConfigured && !input.institutionLoggedIn && input.httpStatus === 403)
  ) {
    return getLiteratureFailureDisplay('institution_login_needed');
  }

  // 6. No legal free fulltext found
  return getLiteratureFailureDisplay('no_legal_free_fulltext');
}
