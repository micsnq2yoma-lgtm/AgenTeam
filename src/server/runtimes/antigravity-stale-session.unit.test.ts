import { isMalformedMediaDiagnostic, isMalformedMediaError } from '../session-core/malformed-media';
import { decideExternalInjectedTurnResult, decideTransientProviderTextRetry } from '../session-core/turn-result-policy';
import { classifyRuntimeMediaOrPayloadTooLargeError } from './media-budget-guard';
import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_CONTENT_SAFETY_MESSAGE,
  classifyAntigravityRpcError,
  couldBeAntigravitySafetyFilterPrefix,
  isAcpSessionNotFoundError,
  isAntigravityContentSafetyError,
  isAntigravitySafetyFilterReply,
} from './antigravity';
import {
  ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE,
  InlineMediaBudgetExceededError,
} from './media-budget-guard';
import { StaleRuntimeSessionError } from './types';

describe('antigravity ACP -32002 / Session not found classification', () => {
  it('identifies ACP -32002 and Session not found messages without misclassifying other errors', () => {
    expect(
      isAcpSessionNotFoundError(new RequestError(-32002, 'Resource not found')),
    ).toBe(true);
    expect(
      isAcpSessionNotFoundError(new RequestError(-32603, 'Session not found')),
    ).toBe(true);
    expect(
      isAcpSessionNotFoundError(new RequestError(-32000, 'Authentication required')),
    ).toBe(false);
    expect(isAcpSessionNotFoundError(new Error('Session not found'))).toBe(false);
  });

  it('classifies session/resume -32002 into StaleRuntimeSessionError preserving runtimeSessionId', () => {
    const err = classifyAntigravityRpcError(
      new RequestError(-32002, 'Session not found'),
      'session/resume',
      'acp-sess-stale-1',
    );

    expect(err).toBeInstanceOf(StaleRuntimeSessionError);
    expect((err as StaleRuntimeSessionError).isStaleRuntimeSession).toBe(true);
    expect((err as StaleRuntimeSessionError).runtimeSessionId).toBe(
      'acp-sess-stale-1',
    );
    expect(err.message).toContain('-32002');
    expect(err.message).not.toContain('已恢复');
  });

  it('classifies session/set_config_option -32002 into StaleRuntimeSessionError preserving runtimeSessionId', () => {
    const err = classifyAntigravityRpcError(
      new RequestError(-32002, 'Session not found'),
      'session/set_config_option',
      'acp-sess-stale-2',
    );

    expect(err).toBeInstanceOf(StaleRuntimeSessionError);
    expect((err as StaleRuntimeSessionError).runtimeSessionId).toBe(
      'acp-sess-stale-2',
    );
    expect(err.message).toContain('session/set_config_option');
    expect(err.message).toContain('-32002');
  });

  it('keeps auth/quota/network errors distinct from stale session errors', () => {
    const authErr = classifyAntigravityRpcError(
      new RequestError(-32000, 'auth failed'),
      'session/resume',
      'acp-sess-auth',
    );
    expect(authErr).not.toBeInstanceOf(StaleRuntimeSessionError);
    expect(authErr.message).toContain('登录');
  });

  it('classifies request inline media budget exceeded in RequestError message or data into InlineMediaBudgetExceededError', () => {
    const exactDetail =
      'agent executor error: generating and executing: resolving message[44] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';

    const fromMessage = classifyAntigravityRpcError(
      new RequestError(-32603, exactDetail),
      'session/prompt',
      'acp-sess-media-1',
    );
    expect(fromMessage).toBeInstanceOf(InlineMediaBudgetExceededError);
    expect((fromMessage as InlineMediaBudgetExceededError).source).toBe('runtime');
    expect((fromMessage as InlineMediaBudgetExceededError).rawDetail).toContain(
      '25165824',
    );
    expect(fromMessage.message).toBe(ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE);

    const fromData = classifyAntigravityRpcError(
      new RequestError(-32603, 'Internal error', { detail: exactDetail }),
      'session/prompt',
      'acp-sess-media-2',
    );
    expect(fromData).toBeInstanceOf(InlineMediaBudgetExceededError);
    expect((fromData as InlineMediaBudgetExceededError).source).toBe('runtime');
    expect(fromData.message).toBe(ANTIGRAVITY_INLINE_MEDIA_EXCEEDED_USER_MESSAGE);
  });
});

describe('malformed media', () => {
  it.each([
    '400 INVALID_ARGUMENT: malformed inline_data at message[413] media',
    '400 INVALID_ARGUMENT: malformed inline_data at message[429] media',
    'HTTP 400 INVALID_ARGUMENT: malformed file /tmp/quota/report.xlsx',
    '400 INVALID_ARGUMENT: malformed file /tmp/quota.xlsx',
    '400 INVALID_ARGUMENT: malformed file /tmp/413.xlsx',
    '400 INVALID_ARGUMENT: malformed file /tmp/req-413.xlsx',
    '400 INVALID_ARGUMENT: malformed file (line 413)',
    '400 INVALID_ARGUMENT: malformed file /tmp/a-429.xlsx',
    '400 INVALID_ARGUMENT: image generation failed: image is malformed',
    '400 INVALID_ARGUMENT: failed to generate image: malformed input image',
    '400 INVALID_ARGUMENT: corrupted image',
  ])('keeps explicit media damage distinct from incidental status tokens: %s', text => {
    expect(isMalformedMediaError(text)).toBe(true);
    expect(isMalformedMediaDiagnostic('agent executor error: ' + text)).toBe(true);
    expect(classifyAntigravityRpcError(new RequestError(-32603, text), 'session/prompt')).toMatchObject({
      code: 'MALFORMED_MEDIA', message: expect.stringContaining('开启新轮次'),
    });
    expect(classifyRuntimeMediaOrPayloadTooLargeError(text, 'antigravity')).toMatchObject({
      kind: 'malformed_media', recoverableWithFreshSession: false,
    });
  });

  it.each([
    '400 INVALID_ARGUMENT unsupported image model gemini-foo',
    '400 INVALID_ARGUMENT malformed image generation request',
    '400 INVALID_ARGUMENT unsupported model for image input',
    '400 INVALID_ARGUMENT failed to generate image: unsupported request',
    'INVALID_ARGUMENT malformed model ID with inline_data',
    'INVALID_ARGUMENT malformed tool schema: file_data',
    '413 payload too large: malformed inline_data',
    '429 rate limit exceeded: malformed file_data',
    '413: malformed inline_data',
    '429: malformed file_data',
    'HTTP 413: malformed inline_data',
    '400 INVALID_ARGUMENT: quota exhausted: malformed inline_data',
    'status_code=429 malformed file_data',
    '{"code":413,"message":"malformed inline_data"}',
    'quota exceeded: malformed inline_data',
    'resource_exhausted: malformed file_data',
    'rate_limit_exceeded: malformed file_data',
    'request entity too large: malformed inline_data',
    'INVALID_ARGUMENT: tools[0].input_schema contains inline_data',
    'INVALID_ARGUMENT: unsupported mime_type application/pdf',
    'INVALID_ARGUMENT: media_resolve failed: file not found',
  ])('does not blame file history for %s', text => {
    expect(isMalformedMediaError(text)).toBe(false);
    expect(isMalformedMediaDiagnostic('agent executor error: ' + text)).toBe(false);
    expect(classifyAntigravityRpcError(new RequestError(-32603, text), 'session/prompt').message)
      .not.toContain('开启新轮次');
    expect(classifyRuntimeMediaOrPayloadTooLargeError(text, 'antigravity')?.kind).not.toBe('malformed_media');
    expect(decideExternalInjectedTurnResult({ idleCompleted: true, turnSucceeded: false, error: text }))
      .toMatchObject({ status: 503, error: text });
  });

  it.each([
    'agent executor error: INVALID_ARGUMENT: malformed inline_data (application/vnd.ms-excel)',
    '[error] INVALID_ARGUMENT: malformed file export.xlsx',
    'agent executor error: 400 INVALID_ARGUMENT: cannot decode image',
    'agent executor error: 400 INVALID_ARGUMENT: malformed file',
  ])('identifies standalone malformed media diagnostics: %s', text => {
    expect(isMalformedMediaDiagnostic(text)).toBe(true);
    expect(classifyRuntimeMediaOrPayloadTooLargeError(text, 'antigravity')).toMatchObject({
      kind: 'malformed_media', recoverableWithFreshSession: false,
    });
  });


  it('handles an HTTP status on the error object and a malformed file diagnostic', () => {
    const error = Object.assign(new Error('INVALID_ARGUMENT: malformed file'), { status: 400 });
    expect(classifyAntigravityRpcError(error, 'session/prompt')).toMatchObject({ code: 'MALFORMED_MEDIA' });
  });

  it('recognizes malformed media from a provider error with a file extension', () => {
    const result = classifyAntigravityRpcError(new Error('HTTP 400 INVALID_ARGUMENT malformed export.xlsx'), 'session/prompt');
    expect(result).toMatchObject({ code: 'MALFORMED_MEDIA' });
  });

  it('maps nested ACP data before budget recovery and transient backoff', () => {
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const rpc = new RequestError(-32603, 'Internal error', {
      error: { code: 400, status: 'INVALID_ARGUMENT', message: 'malformed ' + mime },
    });
    const error = classifyAntigravityRpcError(rpc, 'session/prompt');
    expect(error).toMatchObject({ code: 'MALFORMED_MEDIA', message: expect.stringContaining('开启新轮次') });
    const text = 'API error: 400 INVALID_ARGUMENT: cannot parse file; temporarily unavailable; payload too large';
    expect(classifyRuntimeMediaOrPayloadTooLargeError(text, 'antigravity')).toMatchObject({
      kind: 'malformed_media', recoverableWithFreshSession: false,
    });
    expect(decideTransientProviderTextRetry({ resultText: text, currentAttempt: 0, isError: false }))
      .toMatchObject({ retry: false, error: null });
    expect(decideExternalInjectedTurnResult({ idleCompleted: true, turnSucceeded: false, error: error.message }))
      .toMatchObject({ success: false, status: 400 });
  });

  it.each([
    ['429 rate limit exceeded', '频繁'], ['quota exhausted', '额度'], ['connection timeout', '连接'],
    ['400 INVALID_ARGUMENT malformed tool arguments', 'ACP'],
    ['400 INVALID_ARGUMENT malformed request', 'ACP'],
    ['400 INVALID_ARGUMENT unknown image generation model', 'ACP'],
    ['400 INVALID_ARGUMENT malformed tool schema for image generation', 'ACP'],
    ['HTTP 429 rate limit exceeded: 400 requests for image, malformed', '频繁'],
  ])('keeps %s separate', (detail, expected) => {
    expect(classifyAntigravityRpcError(new RequestError(-32603, detail), 'session/prompt').message).toContain(expected);
  });
});

describe('antigravity content safety filter classification', () => {
  it.each([
    'transport error (InvalidArgument, HTTP 400): The response was blocked by content safety filters.: FAILED_PRECONDITION (code 400): The response was blocked by content safety filters.',
    'FAILED_PRECONDITION (code 400): The response was blocked by content safety filters.',
    'blocked by safety filters',
    'finishReason=PROHIBITED_CONTENT',
    'finishReason=RECITATION',
    'finishReason=BLOCKLIST',
  ])('classifies RPC content safety error into actionable Chinese message: %s', detail => {
    expect(isAntigravityContentSafetyError(detail)).toBe(true);
    const fromMsg = classifyAntigravityRpcError(
      new RequestError(-32603, detail),
      'session/prompt',
      'acp-sess-safety-1',
    );
    expect(fromMsg.message).toBe(ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);
    expect(fromMsg.message).toContain('内容安全过滤');
    expect(fromMsg.message).toContain('/compact');
    expect(fromMsg.message).not.toContain('ACP -32603');

    const fromData = classifyAntigravityRpcError(
      new RequestError(-32603, 'Internal error', { detail }),
      'session/prompt',
      'acp-sess-safety-2',
    );
    expect(fromData.message).toBe(ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);

    const fromNestedErrorData = classifyAntigravityRpcError(
      new RequestError(-32603, 'Internal error', { error: { code: 400, message: detail } }),
      'session/prompt',
      'acp-sess-safety-3',
    );
    expect(fromNestedErrorData.message).toBe(ANTIGRAVITY_CONTENT_SAFETY_MESSAGE);
  });

  it.each([
    'InvalidArgument: failed to read blocklist.json',
    'InvalidArgument: poetry recitation file missing',
    'failed to parse prohibited_content.md',
  ])('does not misclassify benign lowercase filenames/messages as content safety errors: %s', detail => {
    expect(isAntigravityContentSafetyError(detail)).toBe(false);
    expect(classifyAntigravityRpcError(new RequestError(-32603, detail), 'session/prompt').message).toContain('ACP -32603');
  });

  it('matches standalone safety warning replies and prefix detection strictly without false positives', () => {
    expect(isAntigravitySafetyFilterReply('⚠️ The response was blocked by content safety filters.')).toBe(true);
    expect(isAntigravitySafetyFilterReply('  The response was blocked by content safety filters.  \n')).toBe(true);
    expect(isAntigravitySafetyFilterReply('⚠ The response was blocked by safety filters')).toBe(true);
    expect(isAntigravitySafetyFilterReply('Warning: The response was blocked by content safety filters.')).toBe(true);

    // Prefix checks: zero buffering for normal prose, true only for genuine warning prefixes
    expect(couldBeAntigravitySafetyFilterPrefix('你好，这是正常中文回复')).toBe(false);
    expect(couldBeAntigravitySafetyFilterPrefix('Hello world')).toBe(false);
    expect(couldBeAntigravitySafetyFilterPrefix('⚠️ ')).toBe(true);
    expect(couldBeAntigravitySafetyFilterPrefix('Warning: ')).toBe(true);
    expect(couldBeAntigravitySafetyFilterPrefix('⚠️ The response was blocked by ')).toBe(true);
    expect(couldBeAntigravitySafetyFilterPrefix('⚠️ The response was blocked by content safety filters.')).toBe(true);
    expect(couldBeAntigravitySafetyFilterPrefix('⚠️ The response was blocked by content safety filters.\n这是说明')).toBe(false);

    // Must NEVER false-positive on normal prose that merely mentions/quotes the warning string
    expect(
      isAntigravitySafetyFilterReply(
        '排查结论：底层 agy CLI 返回了 ⚠️ The response was blocked by content safety filters.，建议重试或执行 /compact。',
      ),
    ).toBe(false);
    expect(
      isAntigravitySafetyFilterReply(
        '⚠️ The response was blocked by content safety filters.\n\n补充说明：以上是复现日志。',
      ),
    ).toBe(false);
    expect(isAntigravitySafetyFilterReply('')).toBe(false);
  });
});
