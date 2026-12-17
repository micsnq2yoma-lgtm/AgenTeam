import { createHash } from 'node:crypto';
import { chmod, link, mkdtemp, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  REPLY_INLINE_MAX_BYTES,
  buildReplyBody,
  buildReplyRefSummary,
  materializeReplyBody,
} from './reply-body';

vi.hoisted(() => {
  if (process.env.INBOX_CI_ROOT && process.env.INBOX_GUARD_PID !== String(process.pid)) process.exit(86);
});

const fault = vi.hoisted(() => ({ denyOnce: false, race: false, linkedModes: [] as number[] }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  function checkPermission() {
    if (!fault.denyOnce) return;
    fault.denyOnce = false;
    throw Object.assign(new Error('synthetic chmod failure'), { code: 'EPERM' });
  }
  return {
    ...fs,
    chmod: async (...args: Parameters<typeof fs.chmod>) => {
      checkPermission();
      return fs.chmod(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const chmod = file.chmod.bind(file);
      file.chmod = async mode => {
        checkPermission();
        return chmod(mode);
      };
      return file;
    },
    link: async (source: string, target: string) => {
      fault.linkedModes.push((await fs.stat(source)).mode & 0o777);
      if (fault.race) {
        fault.race = false;
        await fs.writeFile(target, await fs.readFile(source), { flag: 'wx', mode: 0o600 });
      }
      return fs.link(source, target);
    },
  };
});
let refDir: string;

beforeEach(async () => {
  refDir = await mkdtemp(join(tmpdir(), 'agenteam-reply-body-'));
});

afterEach(async () => {
  await rm(refDir, { recursive: true, force: true });
});

describe('buildReplyBody', () => {
  it('passes text, error and attachment hints through unchanged', () => {
    expect(buildReplyBody({ text: 'done' })).toBe('done');
    expect(buildReplyBody({ text: '' })).toBe('(no text response)');
    expect(buildReplyBody({
      text: 'partial output',
      error: { code: 'aborted', message: 'Turn stopped' },
      attachmentHints: ['/tmp/a.png'],
    })).toBe('[ERROR aborted] Turn stopped\npartial output\n\nAttachments: /tmp/a.png');
  });
});

describe('materializeReplyBody', () => {
  it('inlines replies at or below the soft threshold', async () => {
    const body = 'x'.repeat(REPLY_INLINE_MAX_BYTES - 1);
    const result = await materializeReplyBody(body, { messageId: 'short', refDir });

    expect(result).toEqual({ text: body });
  });

  it('persists oversized replies verbatim and returns a compact ref summary', async () => {
    const head = 'HEAD-MARKER ' + '甲'.repeat(1500);
    const tail = '乙'.repeat(1500) + ' TAIL-MARKER';
    const body = `${head}\n${'丙'.repeat(4000)}\n${tail}`;
    const bytes = Buffer.byteLength(body, 'utf8');
    expect(bytes).toBeGreaterThan(REPLY_INLINE_MAX_BYTES);

    const result = await materializeReplyBody(body, {
      messageId: 'long-reply',
      refDir,
      status: 'ok',
      turnId: 'turn-42',
      requestEventIds: ['req-1'],
    });

    expect(result.refPath).toBeDefined();
    // The artifact is exactly the original body — nothing is lost.
    await expect(readFile(result.refPath!, 'utf8')).resolves.toBe(body);
    expect(result.text).toContain('[LONG REPLY — full content saved to ref]');
    expect(result.text).toContain(`ref: ${result.refPath}`);
    expect(result.text).toContain(`size: ${bytes} bytes`);
    expect(result.text).toContain('status: ok');
    expect(result.text).toContain('turn_id: turn-42');
    expect(result.text).toContain('request_event_ids: req-1');
    expect(result.text).toContain('HEAD-MARKER');
    expect(result.text).toContain('TAIL-MARKER');
    expect(result.text).toContain('bytes omitted');
    expect(result.text).not.toContain('�');
    // The summary is far smaller than the original body.
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThan(bytes);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThan(12 * 1024);
  });

  it('keeps the sole published file read-only on reuse', async () => {
    const body = 'z'.repeat(REPLY_INLINE_MAX_BYTES + 10);
    const result = await materializeReplyBody(body, { messageId: 'readonly', refDir });
    const target = result.refPath!;
    const first = await stat(target);
    expect(first.nlink).toBe(1);
    if (process.platform === 'win32') {
      expect(first.mode & 0o222).toBe(0);
      // r+ asks the OS for write access without truncating the original.
      const tryWrite = async () => (await open(target, 'r+')).close();
      await expect(tryWrite()).rejects.toMatchObject({ code: expect.stringMatching(/^(EPERM|EACCES)$/) });
    } else {
      expect(first.mode & 0o777).toBe(0o400);
    }
    const replay = await materializeReplyBody(body, { messageId: 'replay', refDir });
    expect(replay.refPath).toBe(target);
    expect(await stat(target)).toMatchObject({ dev: first.dev, ino: first.ino, mode: first.mode, nlink: 1 });
    expect(await readFile(target, 'utf8')).toBe(body);
  });

  it('records error status in the summary', async () => {
    const body = '[ERROR aborted] stopped\n' + 'q'.repeat(REPLY_INLINE_MAX_BYTES);
    const result = await materializeReplyBody(body, {
      messageId: 'error-reply',
      refDir,
      status: 'error',
    });
    expect(result.text).toContain('status: error');
    await expect(readFile(result.refPath!, 'utf8')).resolves.toBe(body);
  });

  it('builds the summary without a ref when called directly', async () => {
    const text = buildReplyRefSummary('short body', '/tmp/ref.md', 10, { messageId: 'x' });
    expect(text).toContain('ref: /tmp/ref.md');
    expect(text).toContain('[head]');
    expect(text).toContain('[tail]');
  });
});

describe('protected result publication', () => {
  const text = 'synthetic private result';
  const name = createHash('sha256').update(text).digest('hex') + '.md';
  const publish = (messageId = 'r') =>
    materializeReplyBody(text, { refDir, messageId, resultMode: 'receipt' });

  beforeEach(() => {
    fault.denyOnce = false;
    fault.race = false;
    fault.linkedModes.length = 0;
  });

  it('never publishes on first chmod failure and retries the same bytes safely', async () => {
    fault.denyOnce = true;
    await expect(publish()).rejects.toThrow('synthetic chmod failure');
    expect(await readdir(refDir)).toEqual([]);
    const retry = await publish('retry');
    expect(await readFile(retry.refPath!, 'utf8')).toBe(text);
    expect((await stat(retry.refPath!)).mode & 0o222).toBe(0);
    expect(await readdir(refDir)).toEqual([name]);
  });

  it('protects the inode before linking and shares one result across concurrent requests', async () => {
    const results = await Promise.all(['a', 'b', 'c'].map(publish));
    expect(fault.linkedModes.map(mode => mode & 0o222)).toEqual([0]);
    expect(new Set(results.map(result => result.refPath))).toEqual(new Set([join(refDir, name)]));
    expect(await readdir(refDir)).toEqual([name]);
  });

  it.each(['pre-existing', 'concurrent'])('refuses a %s writable same-content file without changing it', async scenario => {
    const target = join(refDir, name);
    if (scenario === 'pre-existing') await writeFile(target, text, { mode: 0o600 });
    else fault.race = true;
    await expect(publish()).rejects.toThrow();
    expect((await stat(target)).mode & 0o200).toBe(0o200);
    expect(await readFile(target, 'utf8')).toBe(text);
    expect(await readdir(refDir)).toEqual([name]);
  });

  it('refuses an untrusted hard link even with read-only matching bytes', async () => {
    const other = join(refDir, 'other');
    await writeFile(other, text);
    await chmod(other, 0o400);
    await link(other, join(refDir, name));
    await expect(publish()).rejects.toThrow();
    expect(await readFile(other, 'utf8')).toBe(text);
    expect((await stat(other)).nlink).toBe(2);
  });

  it('does not follow a substituted result symlink', async () => {
    const other = join(refDir, 'other');
    await writeFile(other, text);
    await symlink(other, join(refDir, name));
    await expect(publish()).rejects.toThrow();
    expect(await readFile(other, 'utf8')).toBe(text);
    expect((await stat(other)).mode & 0o200).toBe(0o200);
  });
});
