import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { describe, expect, it } from 'vitest';
import {
  classifyAntigravityRpcError,
  isAcpSessionNotFoundError,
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
