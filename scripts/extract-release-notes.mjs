import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_RELEASE_NOTES_BYTES = 16 * 1024; // 16 KiB

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Truncate UTF-8 text so its encoded byte length never exceeds `maxBytes`,
 * strictly respecting Unicode code point boundaries (never splitting a
 * multi-byte CJK character or emoji surrogate pair).
 */
export function truncateUtf8Bytes(text, maxBytes = MAX_RELEASE_NOTES_BYTES) {
  const input = String(text ?? '');
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return '';
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let bytes = 0;
  let out = '';
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out.trimEnd();
}

function isHorizontalRuleLine(line) {
  return /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line);
}

/**
 * Extract the Markdown body for a specific release version from CHANGELOG.md.
 *
 * Matches level-2 headings such as:
 *   - `## [0.8.20] - 2026-12-16`
 *   - `## [0.8.20]`
 *   - `## [v0.8.20] - 2026-12-16`
 *   - `## v0.8.20 - 2026-12-16`
 *   - `## v0.8.20`
 *   - `## 0.8.20`
 *
 * Strips the version heading itself, trims leading/trailing blank lines and
 * section-separator horizontal rules (`---`), truncates safely to `maxBytes`
 * UTF-8 bytes, and returns `""` gracefully when no matching section exists.
 */
export function extractReleaseNotesFromMarkdown(
  markdown,
  version,
  { maxBytes = MAX_RELEASE_NOTES_BYTES } = {},
) {
  const rawVersion = String(version ?? '').trim();
  if (!rawVersion || typeof markdown !== 'string' || markdown.length === 0) {
    return '';
  }
  const normalizedVersion = rawVersion.startsWith('v') || rawVersion.startsWith('V')
    ? rawVersion.slice(1)
    : rawVersion;
  if (!normalizedVersion) return '';

  const escaped = escapeRegExp(normalizedVersion);
  const headingRe = new RegExp(
    `^##\\s+(?:\\[[vV]?${escaped}\\]|[vV]?${escaped})(?:\\s+(?:[-–—].*|\\(.*\\))|\\s*)$`,
  );
  const nextSectionRe = /^##\s+/;

  const lines = markdown.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let startIndex = -1;
  let endIndex = lines.length;
  let fence = '';
  for (const [index, line] of lines.entries()) {
    // A fenced example can contain both version headings and shell comments.
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    if (startIndex < 0) {
      if (headingRe.test(line.trimEnd())) startIndex = index + 1;
    } else if (nextSectionRe.test(line)) {
      endIndex = index;
      break;
    }
  }
  if (startIndex < 0) return '';

  const sectionLines = lines.slice(startIndex, endIndex);
  while (
    sectionLines.length > 0
    && (sectionLines[0].trim() === '' || isHorizontalRuleLine(sectionLines[0]))
  ) {
    sectionLines.shift();
  }
  while (
    sectionLines.length > 0
    && (
      sectionLines[sectionLines.length - 1].trim() === ''
      || isHorizontalRuleLine(sectionLines[sectionLines.length - 1])
    )
  ) {
    sectionLines.pop();
  }

  const body = sectionLines.join('\n').trim();
  if (!body) return '';
  return truncateUtf8Bytes(body, maxBytes);
}

/**
 * Read a CHANGELOG file and extract release notes for `version`.
 * Returns `""` gracefully if the file does not exist or the version heading
 * is absent (never throws to block a release).
 */
export async function extractReleaseNotesFromFile(
  changelogPath,
  version,
  options = {},
) {
  try {
    const content = await readFile(changelogPath, 'utf8');
    return extractReleaseNotesFromMarkdown(content, version, options);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return '';
    }
    throw err;
  }
}

function parseCliArgs(argv) {
  const repoRoot = resolve(import.meta.dirname, '..');
  let version = '';
  let changelogPath = join(repoRoot, 'CHANGELOG.md');
  let maxBytes = MAX_RELEASE_NOTES_BYTES;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--version') {
      version = argv[++i] ?? '';
      if (!version) throw new Error('Missing value for --version');
    } else if (arg === '--changelog') {
      const value = argv[++i];
      if (!value) throw new Error('Missing value for --changelog');
      changelogPath = resolve(value);
    } else if (arg === '--max-bytes') {
      const value = Number(argv[++i]);
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error('Invalid value for --max-bytes');
      }
      maxBytes = value;
    } else {
      throw new Error(
        'Usage: node scripts/extract-release-notes.mjs --version <X.Y.Z> [--changelog <path>] [--max-bytes <n>]',
      );
    }
  }
  if (!version) {
    throw new Error(
      'Usage: node scripts/extract-release-notes.mjs --version <X.Y.Z> [--changelog <path>] [--max-bytes <n>]',
    );
  }
  return { version, changelogPath, maxBytes };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { version, changelogPath, maxBytes } = parseCliArgs(process.argv.slice(2));
  const notes = await extractReleaseNotesFromFile(changelogPath, version, { maxBytes });
  if (notes) {
    process.stdout.write(`${notes}\n`);
  }
}
