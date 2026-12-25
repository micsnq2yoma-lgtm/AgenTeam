import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import type { SessionMessage } from '../types/session';

// Simulate production esbuild bundle where bare `import('sharp')` fails because
// `@img/sharp-<triple>/sharp.node` cannot resolve relative to `server-dist.js`.
vi.mock('sharp', () => {
  throw new Error('Cannot find native sharp.node from bundled server-dist.js');
});
import type { ResolvedImagePayload } from './types';
import {
  ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE,
  ANTIGRAVITY_INLINE_MEDIA_LIMIT_BYTES,
  GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
  InlineMediaBudgetExceededError,
  SINGLE_IMAGE_TOO_LARGE_USER_MESSAGE,
  buildMediaBudgetRecoveryPrompt,
  classifyRuntimeMediaOrPayloadTooLargeError,
  estimateBase64ByteLength,
  formatMediaBudgetUserError,
  isInlineMediaBudgetExceededError,
  prepareAntigravityImagesWithinBudget,
} from './media-budget-guard';

function makeBase64OfBytes(byteCount: number): string {
  return Buffer.alloc(byteCount, 0x61).toString('base64');
}

describe('media-budget-guard', () => {
  const EXACT_ANTIGRAVITY_ERROR =
    'agent executor error: generating and executing: resolving message[44] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';

  it('detects the exact Antigravity 24 MiB inline media budget error from strings and RPC error.data', () => {
    expect(isInlineMediaBudgetExceededError(EXACT_ANTIGRAVITY_ERROR)).toBe(true);
    expect(
      isInlineMediaBudgetExceededError({
        code: -32603,
        message: 'Internal error',
        data: { detail: EXACT_ANTIGRAVITY_ERROR },
      }),
    ).toBe(true);
    expect(isInlineMediaBudgetExceededError('prompt is too long: 210000 tokens')).toBe(
      false,
    );
  });

  it('classifies media/payload-too-large errors horizontally across all 4 runtimes without false positives', () => {
    // 1. Antigravity
    const agy = classifyRuntimeMediaOrPayloadTooLargeError(
      EXACT_ANTIGRAVITY_ERROR,
      'antigravity',
    );
    expect(agy).toMatchObject({
      kind: 'inline_media_budget',
      recoverableWithFreshSession: true,
      userMessage: ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE,
    });

    // 2. Builtin (Claude Agent SDK) — user-facing Chinese message, no external fresh-session loop
    const builtin413 = classifyRuntimeMediaOrPayloadTooLargeError(
      'API Error: 413 {"type":"error","error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
      'builtin',
    );
    expect(builtin413).toMatchObject({
      kind: 'request_too_large',
      recoverableWithFreshSession: false,
      userMessage: GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
    });

    const builtinImage = classifyRuntimeMediaOrPayloadTooLargeError(
      'messages.0.content.1.image: image exceeds 5 MB maximum: 6291456 bytes > 5242880 bytes',
      'builtin',
    );
    expect(builtinImage).toMatchObject({
      kind: 'image_too_large',
      recoverableWithFreshSession: false,
      userMessage: SINGLE_IMAGE_TOO_LARGE_USER_MESSAGE,
    });

    // 3. Claude Code — external runtime can recover once from accumulated request_too_large
    const cc = classifyRuntimeMediaOrPayloadTooLargeError(
      '413 Request Entity Too Large (request_too_large)',
      'claude-code',
    );
    expect(cc).toMatchObject({
      kind: 'request_too_large',
      recoverableWithFreshSession: true,
      userMessage: GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
    });

    // 4. Codex — external runtime can recover once from Payload Too Large
    const codex = classifyRuntimeMediaOrPayloadTooLargeError(
      'HTTP status 413: Payload Too Large',
      'codex',
    );
    expect(codex).toMatchObject({
      kind: 'request_too_large',
      recoverableWithFreshSession: true,
      userMessage: GENERIC_REQUEST_MEDIA_TOO_LARGE_USER_MESSAGE,
    });

    // Pre-send InlineMediaBudgetExceededError must NEVER trigger fresh-session recovery
    const preSendErr = new InlineMediaBudgetExceededError(
      'antigravity',
      'pre-send > 20 MiB',
      'presend',
    );
    expect(
      classifyRuntimeMediaOrPayloadTooLargeError(preSendErr, 'antigravity'),
    ).toMatchObject({
      kind: 'inline_media_budget',
      recoverableWithFreshSession: false,
      userMessage: ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE,
    });

    // Guard against false positives (ordinary numbers containing 413 or token-window errors)
    expect(formatMediaBudgetUserError('Processed 413 files successfully', 'codex')).toBeNull();
    expect(formatMediaBudgetUserError('context_length_exceeded: max tokens', 'claude-code')).toBeNull();
  });

  it('pre-send budget guard passes images under budget, compresses over-budget images, and rejects if still over budget', async () => {
    const smallImg: ResolvedImagePayload = {
      name: 'small.png',
      mimeType: 'image/png',
      data: makeBase64OfBytes(1024),
    };
    const resizeSpy = vi.fn(async (img: ResolvedImagePayload) => ({
      ...img,
      mimeType: 'image/jpeg',
      data: makeBase64OfBytes(256),
    }));

    // Under budget: untouched, resize not invoked
    const under = await prepareAntigravityImagesWithinBudget([smallImg], {
      maxTotalBytes: 2048,
      resizeImage: resizeSpy,
    });
    expect(under).toHaveLength(1);
    expect(under[0].data).toBe(smallImg.data);
    expect(resizeSpy).not.toHaveBeenCalled();

    // Over budget -> compresses and succeeds within budget
    const big1: ResolvedImagePayload = {
      name: 'big1.png',
      mimeType: 'image/png',
      data: makeBase64OfBytes(1500),
    };
    const big2: ResolvedImagePayload = {
      name: 'big2.png',
      mimeType: 'image/png',
      data: makeBase64OfBytes(1500),
    };
    const compressed = await prepareAntigravityImagesWithinBudget([big1, big2], {
      maxTotalBytes: 2048,
      resizeImage: resizeSpy,
    });
    expect(resizeSpy).toHaveBeenCalled();
    expect(compressed).toHaveLength(2);
    expect(
      estimateBase64ByteLength(compressed[0].data) +
        estimateBase64ByteLength(compressed[1].data),
    ).toBeLessThanOrEqual(2048);

    // Still over budget after compression -> throws presend InlineMediaBudgetExceededError
    const uncompressible = vi.fn(async (img: ResolvedImagePayload) => img);
    await expect(
      prepareAntigravityImagesWithinBudget([big1, big2], {
        maxTotalBytes: 2048,
        resizeImage: uncompressible,
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof InlineMediaBudgetExceededError &&
        err.source === 'presend' &&
        err.message === ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE &&
        err.rawDetail.includes(String(ANTIGRAVITY_INLINE_MEDIA_LIMIT_BYTES))
      );
    });
  });

  it('builds a text-only recovery prompt with historical image path refs and zero inline binaries or duplicate current turn', () => {
    const messages: SessionMessage[] = [
      {
        id: 'u-1',
        role: 'user',
        content: '帮我分析这张架构图',
        timestamp: '2026-12-15T05:00:00.000Z',
        attachments: [
          {
            id: 'att-1',
            name: 'arch.png',
            mimeType: 'image/png',
            path: 'attachments/sess-1/arch.png',
          },
        ],
      },
      {
        id: 'a-1',
        role: 'assistant',
        content: '架构图显示有 3 个核心模块。',
        timestamp: '2026-12-15T05:00:10.000Z',
      },
      {
        id: 'u-2',
        role: 'user',
        content: '现在给出优化建议',
        timestamp: '2026-12-15T05:01:00.000Z',
      },
    ];

    const prompt = buildMediaBudgetRecoveryPrompt({
      sessionId: 'sess-1',
      messages,
      excludeMessageId: 'u-2',
      currentUserText: '现在给出优化建议',
    });

    expect(prompt).toContain('<system-reminder>');
    expect(prompt).toContain('帮我分析这张架构图');
    expect(prompt).toContain('[历史图片附件: attachments/sess-1/arch.png]');
    expect(prompt).toContain('架构图显示有 3 个核心模块。');
    expect(prompt).toContain('现在给出优化建议');
    // Current user message should appear only ONCE (not repeated inside excerpt)
    expect(prompt.split('现在给出优化建议').length - 1).toBe(1);
    expect(prompt).not.toContain('data:image/');
  });

  it('aggressive fallback compression uses bundled loadSharp() instead of bare import("sharp") (ISS-043 2B)', async () => {
    const nodeRequire = createRequire(import.meta.url);
    const realSharp = nodeRequire('sharp') as typeof import('sharp');
    // Build a real 1200x1200 PNG (under resizeImageIfNeeded's 1568px & 3.75MB thresholds,
    // so pass-1 leaves it unchanged and pass-2 `compressImageAggressively` MUST execute).
    const width = 1200;
    const height = 1200;
    const rawRgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * 3;
        rawRgb[idx] = (x * 7 + y * 3) & 0xff;
        rawRgb[idx + 1] = (x * 5 + y * 11) & 0xff;
        rawRgb[idx + 2] = (x * 13 + y * 17) & 0xff;
      }
    }
    const pngBuf = await realSharp(rawRgb, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 1 })
      .toBuffer();

    const bigImg: ResolvedImagePayload = {
      name: 'huge.png',
      mimeType: 'image/png',
      data: pngBuf.toString('base64'),
    };
    // Budget smaller than PNG, larger than aggressive 1024px q=65 JPEG
    const maxTotalBytes = Math.floor(pngBuf.length / 2);

    const result = await prepareAntigravityImagesWithinBudget([bigImg], {
      maxTotalBytes,
    });

    expect(result).toHaveLength(1);
    expect(result[0].mimeType).toBe('image/jpeg');
    expect(estimateBase64ByteLength(result[0].data)).toBeLessThanOrEqual(maxTotalBytes);
  });
});
