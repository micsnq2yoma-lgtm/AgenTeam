import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  REPLY_INLINE_MAX_BYTES,
  buildReplyBody,
  buildReplyRefSummary,
  materializeReplyBody,
} from './reply-body';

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

  it('marks the ref artifact read-only on POSIX', async () => {
    if (process.platform === 'win32') return;
    const body = 'z'.repeat(REPLY_INLINE_MAX_BYTES + 10);
    const result = await materializeReplyBody(body, { messageId: 'readonly', refDir });
    const mode = (await stat(result.refPath!)).mode & 0o777;
    expect(mode).toBe(0o444);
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
