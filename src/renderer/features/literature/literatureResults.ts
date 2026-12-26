import { z } from 'zod';
import type { Message } from '@/types/chat';
import type {
  LiteratureLedgerEntry as Entry,
  LiteratureJobItem,
} from '../../../shared/literatureV2';
import { ledgerEntryToLibraryItem } from './LiteratureLibraryPanel';

const search = z.object({
  query: z.string(),
  items: z.array(
    z.object({
      t: z.string().min(1),
      y: z.union([z.string(), z.number()]).nullish(),
      j: z.string().optional(),
      a: z.object({ f: z.string(), l: z.string().optional() }).optional(),
      ids: z.object({
        doi: z.string().optional(),
        pmid: z.string().optional(),
        pmcid: z.string().optional(),
        arxiv: z.string().optional(),
      }),
      oa: z.boolean(),
    }),
  ),
});

const citation = z.object({
  id: z.string(),
  paperId: z.string(),
  label: z.string(),
  paperTitle: z.string(),
  authorsAndJournal: z.string(),
  location: z.string(),
  highlightQuote: z.string().min(1),
  contextBefore: z.string().optional(),
  contextAfter: z.string().optional(),
});
const review = z.object({
  title: z.string(),
  sections: z.array(
    z.object({
      heading: z.string(),
      segments: z.array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({ type: z.literal('citation'), citationId: z.string() }),
        ]),
      ),
    }),
  ),
  citations: z.record(z.string(), citation),
});

function parse(text: string) {
  try {
    return JSON.parse(text.trim().replace(/^\x60{3}json\s*|\x60{3}$/g, '')) as unknown;
  } catch {
    return null;
  }
}
export function literatureResults(messages: Message[]) {
  const fetched = new Set<string>();
  const topics = new Map<string, z.infer<typeof search>['items']>();
  let latest: z.infer<typeof review> | undefined;
  for (const m of messages) {
    const blocks =
      typeof m.content === 'string' ? [{ text: m.content, tool: undefined }] : m.content;
    for (const { tool, text } of blocks) {
      if (
        tool?.result &&
        /literature\.mjs["']?\s+fetch\b/i.test(
          JSON.stringify(tool.parsedInput ?? tool.inputJson ?? tool.input ?? '').replaceAll(
            '\\',
            '',
          ),
        )
      ) {
        const hit = z
          .object({
            status: z.enum(['cached', 'downloaded', 'fulltext_markdown_only']),
            bibKey: z.string().min(1),
          })
          .safeParse(parse(tool.result));
        if (hit.success) fetched.add(hit.data.bibKey);
      }
      if (
        tool?.result &&
        /literature\.mjs["']?\s+search\b/i.test(
          JSON.stringify(tool.parsedInput ?? tool.inputJson ?? tool.input ?? '').replaceAll(
            '\\',
            '',
          ),
        )
      ) {
        const data = search.safeParse(parse(tool.result));
        if (data.success && data.data.items.length) topics.set(tool.id, data.data.items);
      }
      const raw = tool?.result ?? (m.role === 'assistant' ? text : undefined);
      if (raw?.includes('"citations"') && raw.includes('"sections"')) {
        const data = review.safeParse(parse(raw));
        if (data.success) latest = data.data;
      }
    }
  }
  return { topics, latest, fetched };
}
export function itemEntry(entries: Entry[], item: LiteratureJobItem) {
  return entries.find(
    (e) =>
      (e.bibKey && e.bibKey === item.bibKey) ||
      (e.doi && e.doi.toLowerCase() === item.doi?.toLowerCase()) ||
      (e.pmid && e.pmid === item.pmid) ||
      (e.arxivId && e.arxivId === item.arxivId) ||
      (e.pmcid && e.pmcid === item.pmcid) ||
      (e.localPdfPath && e.localPdfPath === item.localPdfPath) ||
      (e.localMdPath && e.localMdPath === item.localMdPath),
  );
}
export const paperId = (e: Entry) => ledgerEntryToLibraryItem(e).id;
export function ris(e: Entry) {
  return [
    'TY  - JOUR',
    'TI  - ' + e.title,
    ...e.authors.map((a) => 'AU  - ' + a),
    e.year && 'PY  - ' + e.year,
    e.journal && 'JO  - ' + e.journal,
    e.doi && 'DO  - ' + e.doi,
    'ER  - ',
  ]
    .filter(Boolean)
    .join('\r\n');
}
export function original(e: Pick<LiteratureJobItem, 'doi' | 'landingUrl'>) {
  if (e.landingUrl && /^https?:\/\//i.test(e.landingUrl)) return e.landingUrl;
  return e.doi ? 'https://doi.org/' + e.doi : undefined;
}
export const normalize = (dir: string) =>
  dir.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
export function paperPath(workspace: string, file: string, ext: 'pdf' | 'md') {
  if (!file) return;
  const root = normalize(workspace) + '/';
  const path = normalize(file).startsWith(root) ? file.slice(root.length) : file;
  const relative = path.replaceAll('\\', '/');
  if (/^papers\/[^/:]+$/i.test(relative) && relative.toLowerCase().endsWith('.' + ext))
    return relative;
}
