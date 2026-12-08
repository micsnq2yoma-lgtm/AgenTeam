import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  __resetFsContentCacheForTest,
  contentSha256,
  getFsContentCacheStats,
  readTextFileCached,
} from './fs-content-cache';

describe('fs-content-cache', () => {
  const roots: string[] = [];

  beforeEach(() => {
    __resetFsContentCacheForTest();
  });

  afterEach(() => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) rmSync(root, { recursive: true, force: true });
    }
  });

  function makeFile(content: string): string {
    const root = mkdtempSync(join(tmpdir(), 'agenteam-fs-cache-'));
    roots.push(root);
    const path = join(root, 'SKILL.md');
    writeFileSync(path, content);
    // Backdate past the racy-timestamp window so the gate is exercised
    // deterministically instead of always falling back to a fresh read.
    const past = new Date(Date.now() - 10_000);
    utimesSync(path, past, past);
    return path;
  }

  it('reuses content and hash when mtime + size are unchanged', () => {
    const path = makeFile('---\nname: alpha\n---\n');

    const first = readTextFileCached(path);
    const second = readTextFileCached(path);

    expect(first.hit).toBe(false);
    expect(second.hit).toBe(true);
    expect(second.content).toBe(first.content);
    expect(second.sha256).toBe(first.sha256);
    expect(getFsContentCacheStats()).toMatchObject({ hits: 1, misses: 1 });
  });

  it('invalidates when content changes even at the same size', () => {
    const path = makeFile('aaaa');
    const first = readTextFileCached(path);

    writeFileSync(path, 'bbbb');
    const past = new Date(Date.now() - 5_000);
    utimesSync(path, past, past);

    const second = readTextFileCached(path);

    expect(second.hit).toBe(false);
    expect(second.content).toBe('bbbb');
    expect(second.sha256).not.toBe(first.sha256);
  });

  it('never trusts a cache entry for a freshly written file (racy mtime guard)', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenteam-fs-cache-racy-'));
    roots.push(root);
    const path = join(root, 'SKILL.md');
    writeFileSync(path, 'fresh');

    const first = readTextFileCached(path);
    const second = readTextFileCached(path);

    expect(first.hit).toBe(false);
    expect(second.hit).toBe(false);
    expect(second.content).toBe('fresh');
  });

  it('normalizes CRLF for the content identity', () => {
    expect(contentSha256('a\r\nb')).toBe(contentSha256('a\nb'));
    expect(contentSha256('a\nb')).not.toBe(contentSha256('a\nc'));
  });
});
