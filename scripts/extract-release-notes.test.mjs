import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  MAX_RELEASE_NOTES_BYTES,
  extractReleaseNotesFromFile,
  extractReleaseNotesFromMarkdown,
  truncateUtf8Bytes,
} from './extract-release-notes.mjs';

const SAMPLE_CHANGELOG = `# Changelog

All notable changes to AgenTeam will be documented in this file.

## [Unreleased]

---

## [0.8.20] - 2026-12-16

### Added

- **版本更新说明浮层**：点击顶栏新版本胶囊查看 Markdown 更新说明后再决定是否下载。
- **跳过此版本 & 自动检查开关**：支持跳过单个版本或彻底关闭自动检查。

### Fixed

- 修复若干已知问题。

---

## v0.8.19 - 2026-12-15

### Fixed

- 正式构建重启更新失败修复。

---

## [0.8.2] - 2026-12-01

### Added

- 早期版本说明。
`;

test('extractReleaseNotesFromMarkdown extracts Keep-a-Changelog [X.Y.Z] section and strips heading and separators', () => {
  const notes = extractReleaseNotesFromMarkdown(SAMPLE_CHANGELOG, '0.8.20');
  assert.ok(!notes.includes('## [0.8.20]'), 'must strip version heading');
  assert.ok(!notes.endsWith('---'), 'must strip trailing horizontal rule');
  assert.ok(notes.startsWith('### Added'));
  assert.ok(notes.includes('版本更新说明浮层'));
  assert.ok(notes.includes('修复若干已知问题。'));
  assert.ok(!notes.includes('0.8.19'), 'must stop before next version section');
});

test('extractReleaseNotesFromMarkdown supports vX.Y.Z headings and v-prefixed version arg', () => {
  const notes = extractReleaseNotesFromMarkdown(SAMPLE_CHANGELOG, 'v0.8.19');
  assert.equal(notes, '### Fixed\n\n- 正式构建重启更新失败修复。');
});

test('extractReleaseNotesFromMarkdown never confuses prefix versions (0.8.2 vs 0.8.20)', () => {
  const notes = extractReleaseNotesFromMarkdown(SAMPLE_CHANGELOG, '0.8.2');
  assert.equal(notes, '### Added\n\n- 早期版本说明。');
});

test('extractReleaseNotesFromMarkdown handles CRLF line endings and missing versions gracefully', () => {
  const crlf = SAMPLE_CHANGELOG.replace(/\n/g, '\r\n');
  const found = extractReleaseNotesFromMarkdown(crlf, '0.8.19');
  assert.equal(found, '### Fixed\n\n- 正式构建重启更新失败修复。');
  assert.equal(extractReleaseNotesFromMarkdown(crlf, '9.9.9'), '');
  assert.equal(extractReleaseNotesFromMarkdown('', '0.8.20'), '');
});

test('truncateUtf8Bytes truncates safely on multibyte UTF-8 boundaries within 16 KiB', () => {
  const emojiAndCjk = '🚀更新日志'.repeat(3000);
  assert.ok(Buffer.byteLength(emojiAndCjk, 'utf8') > MAX_RELEASE_NOTES_BYTES);
  const truncated = truncateUtf8Bytes(emojiAndCjk, MAX_RELEASE_NOTES_BYTES);
  const byteLen = Buffer.byteLength(truncated, 'utf8');
  assert.ok(byteLen <= MAX_RELEASE_NOTES_BYTES);
  assert.ok(byteLen > MAX_RELEASE_NOTES_BYTES - 8);
  // Ensure no broken surrogate pairs / replacement chars.
  assert.equal(Buffer.from(truncated, 'utf8').toString('utf8'), truncated);
  assert.ok(!truncated.includes('\uFFFD'));

  const hugeChangelog = `## [0.9.0]\n\n${emojiAndCjk}\n`;
  const extracted = extractReleaseNotesFromMarkdown(hugeChangelog, '0.9.0');
  assert.ok(Buffer.byteLength(extracted, 'utf8') <= MAX_RELEASE_NOTES_BYTES);
});

test('extractReleaseNotesFromFile returns empty string when CHANGELOG is missing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agenteam-notes-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await extractReleaseNotesFromFile(join(dir, 'MISSING.md'), '0.8.20'), '');

  const path = join(dir, 'CHANGELOG.md');
  await writeFile(path, SAMPLE_CHANGELOG, 'utf8');
  const notes = await extractReleaseNotesFromFile(path, '0.8.20');
  assert.ok(notes.includes('版本更新说明浮层'));
});

test('ignores headings in fenced examples, including a sample of the target version', () => {
  const markdown = [
    '~~~markdown', '## [0.8.20]', 'example', '~~~',
    '## [0.8.20]', 'Real release', '```sh', '## comment', '```', 'After',
    '## v0.8.19', 'Older',
  ].join('\n');
  assert.equal(
    extractReleaseNotesFromMarkdown(markdown, '0.8.20'),
    'Real release\n```sh\n## comment\n```\nAfter',
  );
});
