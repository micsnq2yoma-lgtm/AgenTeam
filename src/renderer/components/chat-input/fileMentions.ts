/**
 * Parser and helpers for `@file` and `@folder` references inside chat/launcher
 * text inputs. Pure functions shared by inline backdrop highlighting, the
 * reference chip strip, and insertion/removal actions — never mutates the
 * underlying wire payload format.
 */

export type FileMentionKind = 'file' | 'folder';

export interface ParsedFileMention {
  /** Exact raw token in the input string (including leading `@`, quotes, and optional `#L...`). */
  raw: string;
  /** Unquoted path without leading `@` or `#L...` line range. */
  path: string;
  /** Optional line range suffix such as `#L10` or `#L10-L25`. */
  lineRange?: string;
  /** Short display label (basename + optional lineRange, or trailing `/` for folders). */
  label: string;
  kind: FileMentionKind;
  /** Start offset (inclusive) of `raw` in the input string. */
  start: number;
  /** End offset (exclusive) of `raw` in the input string. */
  end: number;
}

export type InputMentionSegment =
  | { type: 'text'; text: string; start: number; end: number }
  | { type: 'mention'; mention: ParsedFileMention };

/** Known extensionless filenames that should classify as files rather than folders. */
const EXTENSIONLESS_FILENAMES = new Set([
  'dockerfile',
  'makefile',
  'license',
  'licence',
  'readme',
  'changelog',
  'authors',
  'notice',
  'procfile',
  'gemfile',
  'rakefile',
  'vagrantfile',
  'cmakelists',
]);

/** Common single-segment file extensions recognized even without a path separator. */
const BARE_FILE_EXTENSION_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|md|mdx|txt|pdf|doc|docx|xls|xlsx|ppt|pptx|csv|tsv|xml|yaml|yml|toml|ini|env|conf|cfg|log|html|htm|css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|mp3|wav|mp4|mov|zip|tar|gz|rs|py|go|java|kt|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|bat|cmd|sql|graphql|gql|proto|lock)$/i;

/** Trailing line-range anchor appended by file-preview selection quotes (`#L7` / `#L10-L25`). */
const LINE_RANGE_RE = /(#L\d+(?:-L\d+)?)$/;

/** Characters that may precede `@` for a standalone mention (excludes email prefixes like `a@b.com`). */
const VALID_PRECEDING_CHAR_RE = /^[\s([{"'「『【（《,;:，；：]$/;

/** Characters in a path that can collide with prose delimiters/brackets unless quoted. */
const NEEDS_QUOTING_RE = /[\s()（）[\]【】{}「」『』《》,;'"，；。！？!?：]/;

/** Unquoted token hard stop delimiters (whitespace, quotes, and sentence/clause separators). */
const UNQUOTED_STOP_RE = /[\s"'，；,;。！？!?]/;

/** Mapping from closing bracket/quote characters to their matching opening character. */
const CLOSING_TO_OPENING_BRACKET: Readonly<Record<string, string>> = {
  ')': '(',
  '）': '（',
  ']': '[',
  '】': '【',
  '}': '{',
  '」': '「',
  '』': '『',
  '》': '《',
};

const OPENING_BRACKETS = new Set(Object.values(CLOSING_TO_OPENING_BRACKET));

/** Reserved non-file mentions (agent / session selectors) that must never highlight as files. */
function isReservedNonFileToken(tokenBody: string): boolean {
  return (
    tokenBody.startsWith('Session-id:') ||
    tokenBody.startsWith('session-id:') ||
    tokenBody.startsWith('agent:')
  );
}

/** Format a file/folder path into an `@...` reference token, quoting paths that contain whitespace. */
export function formatFileReferenceToken(path: string): string {
  const trimmed = path.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('@')) {
    const body = trimmed.slice(1);
    return formatFileReferenceToken(body);
  }
  const rangeMatch = LINE_RANGE_RE.exec(trimmed);
  const lineRange = rangeMatch ? rangeMatch[1] : '';
  const pathWithoutRange = lineRange ? trimmed.slice(0, -lineRange.length) : trimmed;
  if (pathWithoutRange.startsWith('"') && pathWithoutRange.endsWith('"') && pathWithoutRange.length >= 2) {
    return `@${pathWithoutRange}${lineRange}`;
  }
  if (NEEDS_QUOTING_RE.test(pathWithoutRange)) {
    return `@"${pathWithoutRange}"${lineRange}`;
  }
  return `@${pathWithoutRange}${lineRange}`;
}

export function normalizePathLookupKey(path: string): string {
  return path.trim().replace(/^"(.*)"$/, '$1').replace(/\\/g, '/').replace(/\/+$/, '');
}

function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\');
}

function looksLikeUrl(value: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value);
}

function splitPathAndRange(rawPath: string): { path: string; lineRange?: string } {
  const match = LINE_RANGE_RE.exec(rawPath);
  if (!match) return { path: rawPath };
  return {
    path: rawPath.slice(0, -match[1].length),
    lineRange: match[1],
  };
}

function isLikelyFilePath(path: string, quoted: boolean, knownKinds?: Readonly<Record<string, FileMentionKind>>): boolean {
  if (!path || looksLikeUrl(path) || isReservedNonFileToken(path)) return false;
  if (knownKinds && knownKinds[normalizePathLookupKey(path)]) return true;
  if (hasPathSeparator(path)) {
    // Reject bare slashes like `@/` or `@\\`
    const stripped = path.replace(/[/\\]+/g, '');
    return stripped.length > 0;
  }
  if (quoted && BARE_FILE_EXTENSION_RE.test(path)) return true;
  return BARE_FILE_EXTENSION_RE.test(path);
}

export function classifyFileMentionKind(
  path: string,
  lineRange?: string,
  knownKinds?: Readonly<Record<string, FileMentionKind>>,
): FileMentionKind {
  const normalized = normalizePathLookupKey(path);
  const known = knownKinds?.[normalized];
  if (known) return known;
  if (lineRange) return 'file';
  if (/[\\/]$/.test(path)) return 'folder';

  const segments = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  const basename = segments[segments.length - 1] ?? '';
  if (!basename) return 'folder';
  if (EXTENSIONLESS_FILENAMES.has(basename.toLowerCase())) return 'file';

  // Basename with a non-leading dot and 1-10 alphanumeric extension characters -> file.
  // Dotfiles/dotfolders like `.claude` or `.git` have dot at index 0 and fall through to folder when inside a path.
  if (/^.+[^./\\]\.[A-Za-z0-9]{1,10}$/.test(basename)) {
    return 'file';
  }
  return hasPathSeparator(path) ? 'folder' : 'file';
}

function buildDisplayLabel(path: string, kind: FileMentionKind, lineRange?: string): string {
  const cleaned = path.replace(/[\\/]+$/, '');
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  const base = segments[segments.length - 1] ?? cleaned;
  if (kind === 'folder') {
    return `${base}/`;
  }
  return lineRange ? `${base}${lineRange}` : base;
}

/**
 * Scan raw input text and return ordered `@file` / `@folder` mentions with exact
 * character offsets. Email addresses (`user@example.com`), `@Agent` mentions,
 * `@Session-id:...`, and plain `@text` are never matched.
 */
export function parseInputFileMentions(
  text: string,
  knownKinds?: Readonly<Record<string, FileMentionKind>>,
): ParsedFileMention[] {
  if (!text || !text.includes('@')) return [];

  const mentions: ParsedFileMention[] = [];
  let i = 0;

  while (i < text.length) {
    const atIndex = text.indexOf('@', i);
    if (atIndex === -1) break;

    if (atIndex > 0 && !VALID_PRECEDING_CHAR_RE.test(text[atIndex - 1])) {
      i = atIndex + 1;
      continue;
    }

    const nextChar = text[atIndex + 1];
    if (!nextChar || /\s/.test(nextChar)) {
      i = atIndex + 1;
      continue;
    }

    if (nextChar === '"') {
      // Quoted path: @"path with spaces/file.pdf" or @"path with spaces/file.ts"#L10-L20
      const closeQuote = text.indexOf('"', atIndex + 2);
      const nextNewline = text.indexOf('\n', atIndex + 2);
      if (closeQuote === -1 || (nextNewline !== -1 && nextNewline < closeQuote)) {
        i = atIndex + 1;
        continue;
      }
      const inner = text.slice(atIndex + 2, closeQuote);
      let end = closeQuote + 1;
      const tailSlice = text.slice(end);
      const tailRangeMatch = /^#L\d+(?:-L\d+)?(?=$|[\s)\]}"'」』】）》,;:，；：。！？!?])/.exec(tailSlice);
      let lineRange: string | undefined;
      let path = inner;
      if (tailRangeMatch) {
        lineRange = tailRangeMatch[0];
        end += lineRange.length;
      } else {
        const split = splitPathAndRange(inner);
        path = split.path;
        lineRange = split.lineRange;
      }

      if (isLikelyFilePath(path, true, knownKinds)) {
        const kind = classifyFileMentionKind(path, lineRange, knownKinds);
        mentions.push({
          raw: text.slice(atIndex, end),
          path,
          lineRange,
          label: buildDisplayLabel(path, kind, lineRange),
          kind,
          start: atIndex,
          end,
        });
        i = end;
        continue;
      }
      i = closeQuote + 1;
      continue;
    }

    // Unquoted token: scan until whitespace, sentence delimiter, or an unmatched
    // outer closing bracket, while tracking per-bracket local depth so balanced
    // in-filename brackets (e.g. `报告（新分工稿）.docx`, `report(v2).pdf`) stay intact.
    let end = atIndex + 1;
    const bracketDepth: Record<string, number> = {};
    while (end < text.length) {
      const ch = text[end];
      if (UNQUOTED_STOP_RE.test(ch)) {
        break;
      }
      if (OPENING_BRACKETS.has(ch)) {
        bracketDepth[ch] = (bracketDepth[ch] ?? 0) + 1;
        end += 1;
        continue;
      }
      const matchingOpen = CLOSING_TO_OPENING_BRACKET[ch];
      if (matchingOpen) {
        const depth = bracketDepth[matchingOpen] ?? 0;
        if (depth > 0) {
          bracketDepth[matchingOpen] = depth - 1;
          end += 1;
          continue;
        }
        break;
      }
      end += 1;
    }
    // Strip trailing colons (e.g. `见 @foo.md：说明`).
    while (end > atIndex + 1 && (text[end - 1] === ':' || text[end - 1] === '：')) {
      end -= 1;
    }

    const tokenBody = text.slice(atIndex + 1, end);
    const { path, lineRange } = splitPathAndRange(tokenBody);

    if (isLikelyFilePath(path, false, knownKinds)) {
      const kind = classifyFileMentionKind(path, lineRange, knownKinds);
      mentions.push({
        raw: text.slice(atIndex, end),
        path,
        lineRange,
        label: buildDisplayLabel(path, kind, lineRange),
        kind,
        start: atIndex,
        end,
      });
      i = end;
      continue;
    }

    i = end;
  }

  return mentions;
}

/** Partition input text into alternating plain text and file/folder mention segments. */
export function splitTextByFileMentions(
  text: string,
  mentions: readonly ParsedFileMention[],
): InputMentionSegment[] {
  if (mentions.length === 0) {
    return text ? [{ type: 'text', text, start: 0, end: text.length }] : [];
  }
  const segments: InputMentionSegment[] = [];
  let cursor = 0;
  for (const mention of mentions) {
    if (mention.start > cursor) {
      segments.push({
        type: 'text',
        text: text.slice(cursor, mention.start),
        start: cursor,
        end: mention.start,
      });
    }
    segments.push({ type: 'mention', mention });
    cursor = mention.end;
  }
  if (cursor < text.length) {
    segments.push({
      type: 'text',
      text: text.slice(cursor),
      start: cursor,
      end: text.length,
    });
  }
  return segments;
}

/** Remove one mention span cleanly, collapsing a redundant adjacent space without disturbing newlines. */
export function removeFileMentionSpan(text: string, mention: Pick<ParsedFileMention, 'start' | 'end'>): {
  nextValue: string;
  nextCaret: number;
} {
  let removeStart = mention.start;
  let removeEnd = mention.end;
  const charBefore = removeStart > 0 ? text[removeStart - 1] : '';
  const charAfter = removeEnd < text.length ? text[removeEnd] : '';

  if (charAfter === ' ') {
    removeEnd += 1;
  } else if (charBefore === ' ' && (charAfter === '' || charAfter === '\n')) {
    removeStart -= 1;
  }

  return {
    nextValue: `${text.slice(0, removeStart)}${text.slice(removeEnd)}`,
    nextCaret: removeStart,
  };
}
