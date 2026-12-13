import { RequestError } from '@agentclientprotocol/sdk/unstable';
import { describe, expect, it } from 'vitest';
import {
  classifyAntigravityRpcError,
  isAcpSessionNotFoundError,
} from './antigravity';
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
});
