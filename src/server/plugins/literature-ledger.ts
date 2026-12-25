/**
 * Single-writer Literature Ledger Service hosted in the Global Sidecar
 * (ISS-042 A5 + A6 + A7 + §3.5):
 *
 * - A5: Per-`papersDir` serialized write mutex + atomic write (zero lost entries
 *       under 50+ concurrent writes).
 * - A6: Corrupt `index.json` / `library.json` is NEVER treated as an empty index
 *       and overwritten — it is backed up to `<file>.corrupt.<timestamp>` first,
 *       then rebuilt from `papers/` artifacts and `library.bib`.
 * - A7: Non-destructive `library.bib` sync — updates only unmodified AgenTeam-
 *       managed blocks (tracked via marker + short hash) while preserving user
 *       comments, custom entries, and manual edits to existing entries.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  LiteratureLedgerEntry,
  LiteratureLedgerIndex,
} from '../../shared/literatureV2';
import { normalizeDoiForCompare, validatePdfBinaryBuffer } from './literature-verifier';

const MANAGED_MARKER_PREFIX = '% agenteam-managed:';

export interface LedgerLookupQuery {
  doi?: string;
  pmid?: string;
  pmcid?: string;
  arxivId?: string;
  sha256?: string;
  bibKey?: string;
}

export interface LedgerLoadResult {
  index: LiteratureLedgerIndex;
  indexPath: string;
  recoveredFromCorrupt: boolean;
  corruptBackupPath?: string;
}

export interface LedgerUpsertResult {
  entry: LiteratureLedgerEntry;
  indexPath: string;
  bibPath: string;
  totalEntries: number;
  recoveredFromCorrupt: boolean;
  corruptBackupPath?: string;
}

function cleanPmid(raw: string | undefined | null): string {
  if (!raw) return '';
  const m = String(raw).trim().match(/^(?:pmid:\s*)?(\d{4,10})$/i);
  return m ? m[1] : '';
}

function cleanPmcid(raw: string | undefined | null): string {
  if (!raw) return '';
  const m = String(raw).trim().match(/^(PMC\d{4,10})$/i);
  return m ? m[1].toUpperCase() : '';
}

function cleanArxivId(raw: string | undefined | null): string {
  if (!raw) return '';
  const s = String(raw)
    .trim()
    .replace(/^https?:\/\/arxiv\.org\/(?:abs|pdf)\//i, '')
    .replace(/^arxiv:\s*/i, '')
    .replace(/\.pdf$/i, '');
  return s;
}

export function resolvePapersDir(workspaceDir: string): string {
  return path.join(path.resolve(workspaceDir), 'papers');
}

export function resolveLedgerIndexPath(papersDir: string, fileName = 'index.json'): string {
  return path.join(path.resolve(papersDir), fileName);
}

export function resolveLibraryBibPath(papersDir: string): string {
  return path.join(path.resolve(papersDir), 'library.bib');
}

function emptyIndex(): LiteratureLedgerIndex {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: [],
  };
}

function atomicWriteText(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tempPath, content, 'utf8');
  let lastError: unknown;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string })?.code;
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') {
        break;
      }
      // Synchronous micro-backoff for Windows antivirus / indexer transient lock.
      const until = Date.now() + 10 * (attempt + 1);
      while (Date.now() < until) {
        // spin briefly
      }
    }
  }
  try {
    fs.unlinkSync(tempPath);
  } catch {
    // ignore cleanup error
  }
  throw lastError;
}

export function entryMatchesLedgerKey(
  entry: Partial<LiteratureLedgerEntry> | null | undefined,
  query: LedgerLookupQuery | null | undefined,
): boolean {
  if (!entry || !query) return false;
  const doi = normalizeDoiForCompare(query.doi);
  const pmid = cleanPmid(query.pmid);
  const pmcid = cleanPmcid(query.pmcid);
  const arxivId = cleanArxivId(query.arxivId).toLowerCase();
  const sha256 = (query.sha256 ?? '').trim().toLowerCase();
  const bibKey = (query.bibKey ?? '').trim();

  if (doi && entry.doi && normalizeDoiForCompare(entry.doi) === doi) return true;
  if (pmid && entry.pmid && cleanPmid(entry.pmid) === pmid) return true;
  if (pmcid && entry.pmcid && cleanPmcid(entry.pmcid) === pmcid) return true;
  if (arxivId && entry.arxivId && cleanArxivId(entry.arxivId).toLowerCase() === arxivId) return true;
  if (sha256 && entry.sha256 && entry.sha256.toLowerCase() === sha256) return true;
  if (bibKey && entry.bibKey && entry.bibKey === bibKey) return true;
  return false;
}

function escapeBibValue(val: string | number | null | undefined): string {
  return String(val ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/[{}]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function buildLedgerBibKey(meta: Partial<LiteratureLedgerEntry>): string {
  const firstAuthor = meta.authors?.[0] || 'Ref';
  const last =
    firstAuthor
      .split(/[\s,]+/)
      .filter(Boolean)
      .slice(-1)[0]
      ?.replace(/[^A-Za-z0-9]/g, '') || 'Ref';
  const year = meta.year ? String(meta.year).slice(0, 4) : 'nd';
  const titleWord =
    String(meta.title || 'paper')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .find((w) => w.length >= 4 && !['with', 'from', 'that', 'this', 'study', 'effect'].includes(w)) ||
    'paper';
  const suffix = meta.pmid
    ? String(meta.pmid).slice(-4)
    : meta.pmcid
      ? String(meta.pmcid).slice(-4)
      : meta.doi
        ? crypto.createHash('sha1').update(meta.doi).digest('hex').slice(0, 4)
        : '';
  return `${last.toLowerCase()}${year}${titleWord}${suffix}`;
}

export function formatLedgerBibtex(meta: Partial<LiteratureLedgerEntry>): string {
  const key = meta.bibKey || buildLedgerBibKey(meta);
  const type = meta.arxivId && !meta.journal ? 'misc' : 'article';
  const fields: string[] = [];
  if (meta.title) fields.push(`  title = {${escapeBibValue(meta.title)}}`);
  if (Array.isArray(meta.authors) && meta.authors.length > 0) {
    fields.push(`  author = {${meta.authors.map(escapeBibValue).join(' and ')}}`);
  }
  if (meta.journal) fields.push(`  journal = {${escapeBibValue(meta.journal)}}`);
  if (meta.year) fields.push(`  year = {${meta.year}}`);
  if (meta.doi) fields.push(`  doi = {${escapeBibValue(meta.doi)}}`);
  if (meta.pmid) fields.push(`  pmid = {${escapeBibValue(meta.pmid)}}`);
  if (meta.pmcid) fields.push(`  pmcid = {${escapeBibValue(meta.pmcid)}}`);
  if (meta.arxivId) {
    fields.push(`  eprint = {${escapeBibValue(meta.arxivId)}}`);
    fields.push('  archivePrefix = {arXiv}');
  }
  if (meta.landingUrl) fields.push(`  url = {${escapeBibValue(meta.landingUrl)}}`);
  return `@${type}{${key},\n${fields.join(',\n')}\n}`;
}

function shortBlockHash(bibBody: string): string {
  return crypto
    .createHash('sha256')
    .update(bibBody.replace(/\r\n/g, '\n').trim())
    .digest('hex')
    .slice(0, 12);
}

interface ParsedBibSegment {
  kind: 'raw' | 'entry';
  text: string;
  bibKey?: string;
  managedKey?: string;
  managedHash?: string;
  bodyText?: string;
}

/**
 * Parse a `.bib` file into preserved raw segments and top-level `@type{key,...}`
 * blocks, recognizing optional `% agenteam-managed: <key> sha=<hash>` markers.
 */
function parseBibFileSegments(content: string): ParsedBibSegment[] {
  const normalized = content.replace(/\r\n/g, '\n');
  const segments: ParsedBibSegment[] = [];
  let i = 0;
  const len = normalized.length;

  const pushRaw = (chunk: string) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === 'raw') {
      prev.text += chunk;
    } else {
      segments.push({ kind: 'raw', text: chunk });
    }
  };

  while (i < len) {
    // Check for managed marker line right before an @entry
    let managedKey: string | undefined;
    let managedHash: string | undefined;
    let entryStart = i;

    if (normalized.startsWith(MANAGED_MARKER_PREFIX, i)) {
      const lineEnd = normalized.indexOf('\n', i);
      if (lineEnd > i) {
        const markerLine = normalized.slice(i, lineEnd).trim();
        const m = markerLine.match(/^%\s*agenteam-managed:\s*(\S+)(?:\s+sha=([a-f0-9]+))?$/i);
        if (m) {
          let afterMarker = lineEnd + 1;
          while (afterMarker < len && (normalized[afterMarker] === ' ' || normalized[afterMarker] === '\t')) {
            afterMarker += 1;
          }
          if (normalized[afterMarker] === '@') {
            managedKey = m[1];
            managedHash = m[2];
            entryStart = afterMarker;
          }
        }
      }
    }

    if (normalized[entryStart] === '@') {
      const openBrace = normalized.indexOf('{', entryStart);
      if (openBrace > entryStart) {
        let depth = 0;
        let cursor = openBrace;
        while (cursor < len) {
          const ch = normalized[cursor];
          if (ch === '{') depth += 1;
          else if (ch === '}') {
            depth -= 1;
            if (depth === 0) {
              cursor += 1;
              break;
            }
          }
          cursor += 1;
        }
        if (depth === 0) {
          const bodyText = normalized.slice(entryStart, cursor);
          const keyMatch = bodyText.match(/^@[A-Za-z]+\s*\{\s*([^,\s]+)\s*,/);
          const bibKey = keyMatch?.[1];
          segments.push({
            kind: 'entry',
            text: normalized.slice(i, cursor),
            bibKey,
            managedKey,
            managedHash,
            bodyText,
          });
          i = cursor;
          continue;
        }
      }
    }

    // Advance one line as raw text
    const nextNl = normalized.indexOf('\n', i);
    if (nextNl < 0) {
      pushRaw(normalized.slice(i));
      break;
    }
    pushRaw(normalized.slice(i, nextNl + 1));
    i = nextNl + 1;
  }

  return segments;
}

/**
 * Non-destructive `library.bib` sync (Advisory A7):
 * - Preserves all user comments, preambles, and user-authored `@entries`.
 * - Updates AgenTeam-managed entries ONLY when the on-disk block still matches
 *   its recorded content hash (`sha=...`). If the user hand-edited a managed
 *   entry, their manual edit is preserved verbatim!
 * - Appends newly added managed entries with `% agenteam-managed: <key> sha=<hash>`.
 */
export function syncLibraryBibNonDestructive(
  papersDir: string,
  entries: readonly LiteratureLedgerEntry[],
): string {
  const dir = path.resolve(papersDir);
  fs.mkdirSync(dir, { recursive: true });
  const bibPath = resolveLibraryBibPath(dir);

  const desiredByKey = new Map<string, string>();
  for (const entry of entries) {
    const key = entry.bibKey || buildLedgerBibKey(entry);
    const body = (entry.bibtex || formatLedgerBibtex({ ...entry, bibKey: key })).trim();
    desiredByKey.set(key, body);
  }

  const existingContent = fs.existsSync(bibPath) ? fs.readFileSync(bibPath, 'utf8') : '';
  const segments = existingContent ? parseBibFileSegments(existingContent) : [];
  const handledKeys = new Set<string>();
  const outputParts: string[] = [];

  for (const seg of segments) {
    if (seg.kind === 'raw') {
      outputParts.push(seg.text);
      continue;
    }

    const key = seg.bibKey || seg.managedKey;
    if (key && desiredByKey.has(key)) {
      handledKeys.add(key);
      const isUnmodifiedManaged =
        Boolean(seg.managedKey) &&
        Boolean(seg.managedHash) &&
        seg.bodyText !== undefined &&
        shortBlockHash(seg.bodyText) === seg.managedHash;

      if (isUnmodifiedManaged) {
        const nextBody = desiredByKey.get(key)!;
        const nextHash = shortBlockHash(nextBody);
        outputParts.push(`${MANAGED_MARKER_PREFIX} ${key} sha=${nextHash}\n${nextBody}`);
      } else {
        // User-authored or user-edited block: preserve verbatim!
        outputParts.push(seg.text);
      }
    } else {
      // Unrelated / user-owned entry: preserve verbatim!
      outputParts.push(seg.text);
    }
  }

  const additions: string[] = [];
  for (const [key, body] of desiredByKey.entries()) {
    if (handledKeys.has(key)) continue;
    const hash = shortBlockHash(body);
    additions.push(`${MANAGED_MARKER_PREFIX} ${key} sha=${hash}\n${body}`);
  }

  let merged = outputParts.join('');
  if (additions.length > 0) {
    const trimmed = merged.replace(/\s+$/, '');
    merged = trimmed ? `${trimmed}\n\n${additions.join('\n\n')}\n` : `${additions.join('\n\n')}\n`;
  } else if (merged && !merged.endsWith('\n')) {
    merged = `${merged}\n`;
  }

  atomicWriteText(bibPath, merged);
  return bibPath;
}

function parseBibField(body: string, fieldName: string): string {
  const re = new RegExp(`\\b${fieldName}\\s*=\\s*\\{([^}]*)\\}`, 'i');
  return body.match(re)?.[1]?.trim() ?? '';
}

function parseMetaFromFilename(fileName: string): Partial<LiteratureLedgerEntry> {
  const base = fileName.replace(/\.(?:pdf|md)$/i, '');
  const parts = base.split('_');
  const year = /^\d{4}$/.test(parts[0] ?? '') ? Number(parts[0]) : null;
  const author = parts[1] && parts[1] !== 'Unknown' ? [parts[1]] : [];
  let pmcid = '';
  let pmid = '';
  let arxivId = '';
  const pmcMatch = base.match(/(?:^|[^A-Za-z0-9])(PMC\d{4,10})(?=$|[^A-Za-z0-9])/i);
  if (pmcMatch) pmcid = pmcMatch[1].toUpperCase();
  const pmidMatch = base.match(/(?:^|[^A-Za-z0-9])PMID(\d{4,10})(?=$|[^A-Za-z0-9])/i);
  if (pmidMatch) pmid = pmidMatch[1];
  const arxivMatch = base.match(/(?:^|[^A-Za-z0-9])arXiv(\d{4}\.\d{4,5}(?:v\d+)?)(?=$|[^A-Za-z0-9])/i);
  if (arxivMatch) arxivId = arxivMatch[1];
  const titleSlug = parts.slice(3).join(' ').trim() || base;
  return {
    title: titleSlug,
    year,
    authors: author,
    pmcid,
    pmid,
    arxivId,
  };
}

/**
 * Rebuild ledger entries from on-disk `papers/` files and `library.bib` when
 * the index file is corrupt (Advisory A6).
 */
function rebuildEntriesFromPapersDir(papersDir: string): LiteratureLedgerEntry[] {
  const dir = path.resolve(papersDir);
  if (!fs.existsSync(dir)) return [];

  const entries: LiteratureLedgerEntry[] = [];
  const nowIso = new Date().toISOString();

  // 1. Recover metadata from existing library.bib if readable
  const bibPath = resolveLibraryBibPath(dir);
  const bibEntriesByKey = new Map<string, Partial<LiteratureLedgerEntry>>();
  if (fs.existsSync(bibPath)) {
    try {
      const segments = parseBibFileSegments(fs.readFileSync(bibPath, 'utf8'));
      for (const seg of segments) {
        if (seg.kind !== 'entry' || !seg.bodyText || !seg.bibKey) continue;
        const rawAuthor = parseBibField(seg.bodyText, 'author');
        const yearStr = parseBibField(seg.bodyText, 'year');
        bibEntriesByKey.set(seg.bibKey, {
          bibKey: seg.bibKey,
          title: parseBibField(seg.bodyText, 'title'),
          authors: rawAuthor ? rawAuthor.split(/\s+and\s+/i).map((s) => s.trim()).filter(Boolean) : [],
          journal: parseBibField(seg.bodyText, 'journal'),
          year: /^\d{4}$/.test(yearStr) ? Number(yearStr) : yearStr || null,
          doi: normalizeDoiForCompare(parseBibField(seg.bodyText, 'doi')),
          pmid: cleanPmid(parseBibField(seg.bodyText, 'pmid')),
          pmcid: cleanPmcid(parseBibField(seg.bodyText, 'pmcid')),
          arxivId: cleanArxivId(parseBibField(seg.bodyText, 'eprint')),
          landingUrl: parseBibField(seg.bodyText, 'url'),
          bibtex: seg.bodyText,
        });
      }
    } catch {
      // Ignore unreadable library.bib during recovery.
    }
  }

  // 2. Scan files directly inside papers/ (skipping _quarantine, .tmp, .part, .corrupt.*)
  const fileNames = fs.readdirSync(dir);
  const groupedByStem = new Map<string, { pdfPath?: string; mdPath?: string }>();
  for (const name of fileNames) {
    if (
      name.startsWith('.') ||
      name.includes('.corrupt.') ||
      name.endsWith('.tmp') ||
      name.endsWith('.part') ||
      name === 'index.json' ||
      name === 'library.json' ||
      name === 'library.bib'
    ) {
      continue;
    }
    const fullPath = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    if (name.toLowerCase().endsWith('.pdf')) {
      const stem = name.slice(0, -4);
      const group = groupedByStem.get(stem) ?? {};
      group.pdfPath = fullPath;
      groupedByStem.set(stem, group);
    } else if (name.toLowerCase().endsWith('.md')) {
      const stem = name.slice(0, -3);
      const group = groupedByStem.get(stem) ?? {};
      group.mdPath = fullPath;
      groupedByStem.set(stem, group);
    }
  }

  const matchedBibKeys = new Set<string>();
  for (const [stem, files] of groupedByStem.entries()) {
    let sha256 = '';
    let validPdfPath = '';
    if (files.pdfPath) {
      try {
        const buf = fs.readFileSync(files.pdfPath);
        const check = validatePdfBinaryBuffer(buf);
        if (check.valid && check.sha256) {
          sha256 = check.sha256;
          validPdfPath = files.pdfPath;
        }
      } catch {
        // Ignore unreadable PDF
      }
    }
    if (!validPdfPath && !files.mdPath) continue;

    const fromName = parseMetaFromFilename(`${stem}.pdf`);
    let bibMatch: Partial<LiteratureLedgerEntry> | undefined;
    for (const [k, candidate] of bibEntriesByKey.entries()) {
      if (entryMatchesLedgerKey(candidate, fromName)) {
        bibMatch = candidate;
        matchedBibKeys.add(k);
        break;
      }
    }

    const merged: Partial<LiteratureLedgerEntry> = {
      ...fromName,
      ...bibMatch,
    };
    const bibKey = merged.bibKey || buildLedgerBibKey(merged);
    entries.push({
      bibKey,
      title: merged.title || stem,
      year: merged.year ?? null,
      journal: merged.journal || '',
      authors: merged.authors ?? [],
      doi: normalizeDoiForCompare(merged.doi),
      pmid: cleanPmid(merged.pmid),
      pmcid: cleanPmcid(merged.pmcid),
      arxivId: cleanArxivId(merged.arxivId),
      sha256,
      localPdfPath: validPdfPath,
      localMdPath: files.mdPath || '',
      localSourcePath: '',
      sourceTier: 'recovered',
      sourceName: 'corrupt-index-rebuild',
      landingUrl: merged.landingUrl || '',
      bibtex: merged.bibtex || formatLedgerBibtex({ ...merged, bibKey }),
      updatedAt: nowIso,
      verificationStatus: 'unconfirmed',
    });
  }

  // Also retain any bib entries that didn't match a filename so metadata isn't silently lost.
  for (const [key, bibEntry] of bibEntriesByKey.entries()) {
    if (matchedBibKeys.has(key)) continue;
    entries.push({
      bibKey: key,
      title: bibEntry.title || key,
      year: bibEntry.year ?? null,
      journal: bibEntry.journal || '',
      authors: bibEntry.authors ?? [],
      doi: bibEntry.doi || '',
      pmid: bibEntry.pmid || '',
      pmcid: bibEntry.pmcid || '',
      arxivId: bibEntry.arxivId || '',
      sha256: '',
      localPdfPath: '',
      localMdPath: '',
      localSourcePath: '',
      sourceTier: 'recovered',
      sourceName: 'library-bib-rebuild',
      landingUrl: bibEntry.landingUrl || '',
      bibtex: bibEntry.bibtex || formatLedgerBibtex({ ...bibEntry, bibKey: key }),
      updatedAt: nowIso,
    });
  }

  return entries;
}

/**
 * Single-writer Literature Ledger Service.
 * All writes to a given `papersDir` are strictly serialized through an in-process
 * promise queue so concurrent downloads never drop entries.
 */
export class LiteratureLedgerService {
  private readonly locks = new Map<string, Promise<void>>();

  private withDirLock<T>(papersDir: string, fn: () => Promise<T> | T): Promise<T> {
    const key = path.resolve(papersDir).toLowerCase();
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    this.locks.set(key, chained);

    return prev
      .then(() => fn())
      .finally(() => {
        release();
        if (this.locks.get(key) === chained) {
          this.locks.delete(key);
        }
      });
  }

  /**
   * Detect the canonical index path for a `papersDir`.
   * Preserves v1 `index.json` while also supporting `library.json` when present.
   */
  private resolveActiveIndexPath(papersDir: string, indexFileName?: string): string {
    if (indexFileName) {
      return resolveLedgerIndexPath(papersDir, indexFileName);
    }
    const v1Path = resolveLedgerIndexPath(papersDir, 'index.json');
    if (fs.existsSync(v1Path)) return v1Path;
    const v2AliasPath = resolveLedgerIndexPath(papersDir, 'library.json');
    if (fs.existsSync(v2AliasPath)) return v2AliasPath;
    return v1Path;
  }

  private loadOrRecoverUnlocked(
    papersDir: string,
    indexFileName?: string,
  ): LedgerLoadResult {
    const dir = path.resolve(papersDir);
    const indexPath = this.resolveActiveIndexPath(dir, indexFileName);
    if (!fs.existsSync(indexPath)) {
      return {
        index: emptyIndex(),
        indexPath,
        recoveredFromCorrupt: false,
      };
    }

    try {
      const rawText = fs.readFileSync(indexPath, 'utf8');
      const parsed = JSON.parse(rawText) as unknown;
      if (
        parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { entries?: unknown }).entries)
      ) {
        const obj = parsed as Partial<LiteratureLedgerIndex>;
        return {
          index: {
            version: typeof obj.version === 'number' ? obj.version : 1,
            updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : new Date().toISOString(),
            entries: obj.entries as LiteratureLedgerEntry[],
          },
          indexPath,
          recoveredFromCorrupt: false,
        };
      }
    } catch {
      // Fall through to corrupt backup + rebuild (NEVER silently overwrite with empty!).
    }

    const backupPath = `${indexPath}.corrupt.${Date.now()}`;
    fs.copyFileSync(indexPath, backupPath);
    const rebuiltEntries = rebuildEntriesFromPapersDir(dir);
    const rebuilt: LiteratureLedgerIndex = {
      version: 1,
      updatedAt: new Date().toISOString(),
      entries: rebuiltEntries,
    };
    atomicWriteText(indexPath, `${JSON.stringify(rebuilt, null, 2)}\n`);
    return {
      index: rebuilt,
      indexPath,
      recoveredFromCorrupt: true,
      corruptBackupPath: backupPath,
    };
  }

  async load(papersDir: string, indexFileName?: string): Promise<LedgerLoadResult> {
    return this.withDirLock(papersDir, () => this.loadOrRecoverUnlocked(papersDir, indexFileName));
  }

  async findCachedEntry(
    papersDir: string,
    query: LedgerLookupQuery,
    indexFileName?: string,
  ): Promise<LiteratureLedgerEntry | null> {
    const { index } = await this.load(papersDir, indexFileName);
    const match = index.entries.find((e) => entryMatchesLedgerKey(e, query));
    if (!match) return null;

    const pdfExists = Boolean(match.localPdfPath && fs.existsSync(match.localPdfPath));
    const mdExists = Boolean(match.localMdPath && fs.existsSync(match.localMdPath));
    if (!pdfExists && !mdExists) return null;
    return match;
  }

  async upsertEntry(
    papersDir: string,
    record: Partial<LiteratureLedgerEntry>,
    options?: { indexFileName?: string },
  ): Promise<LedgerUpsertResult> {
    return this.withDirLock(papersDir, () => {
      const dir = path.resolve(papersDir);
      fs.mkdirSync(dir, { recursive: true });
      const loaded = this.loadOrRecoverUnlocked(dir, options?.indexFileName);
      const index = loaded.index;

      const bibKey = record.bibKey || buildLedgerBibKey(record);
      const normalized: LiteratureLedgerEntry = {
        bibKey,
        title: record.title || '',
        year: record.year ?? null,
        journal: record.journal || '',
        authors: Array.isArray(record.authors) ? record.authors : [],
        doi: normalizeDoiForCompare(record.doi),
        pmid: cleanPmid(record.pmid),
        pmcid: cleanPmcid(record.pmcid),
        arxivId: cleanArxivId(record.arxivId),
        sha256: record.sha256 || '',
        localPdfPath: record.localPdfPath || '',
        localMdPath: record.localMdPath || '',
        localSourcePath: record.localSourcePath || '',
        sourceTier: record.sourceTier || '',
        sourceName: record.sourceName || '',
        landingUrl: record.landingUrl || '',
        bibtex: record.bibtex || formatLedgerBibtex({ ...record, bibKey }),
        updatedAt: new Date().toISOString(),
        ...(record.verificationStatus ? { verificationStatus: record.verificationStatus } : {}),
        ...(record.fulltextOrigin ? { fulltextOrigin: record.fulltextOrigin } : {}),
        ...(record.abstractOnly !== undefined ? { abstractOnly: record.abstractOnly } : {}),
      };

      const existingIdx = index.entries.findIndex((e) => entryMatchesLedgerKey(e, normalized));
      let savedEntry: LiteratureLedgerEntry;
      if (existingIdx >= 0) {
        const prev = index.entries[existingIdx];
        savedEntry = {
          ...prev,
          ...normalized,
          localPdfPath: normalized.localPdfPath || prev.localPdfPath || '',
          localMdPath: normalized.localMdPath || prev.localMdPath || '',
          localSourcePath: normalized.localSourcePath || prev.localSourcePath || '',
          sha256: normalized.sha256 || prev.sha256 || '',
          doi: normalized.doi || prev.doi || '',
          pmid: normalized.pmid || prev.pmid || '',
          pmcid: normalized.pmcid || prev.pmcid || '',
          arxivId: normalized.arxivId || prev.arxivId || '',
        };
        index.entries[existingIdx] = savedEntry;
      } else {
        savedEntry = normalized;
        index.entries.push(savedEntry);
      }

      const payload: LiteratureLedgerIndex = {
        version: index.version || 1,
        updatedAt: new Date().toISOString(),
        entries: index.entries,
      };
      atomicWriteText(loaded.indexPath, `${JSON.stringify(payload, null, 2)}\n`);
      const bibPath = syncLibraryBibNonDestructive(dir, index.entries);

      return {
        entry: savedEntry,
        indexPath: loaded.indexPath,
        bibPath,
        totalEntries: index.entries.length,
        recoveredFromCorrupt: loaded.recoveredFromCorrupt,
        ...(loaded.corruptBackupPath ? { corruptBackupPath: loaded.corruptBackupPath } : {}),
      };
    });
  }
}

let sharedLedgerService: LiteratureLedgerService | null = null;

export function getGlobalLiteratureLedger(): LiteratureLedgerService {
  if (!sharedLedgerService) {
    sharedLedgerService = new LiteratureLedgerService();
  }
  return sharedLedgerService;
}
